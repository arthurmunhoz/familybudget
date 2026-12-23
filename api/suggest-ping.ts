// Vercel serverless: turn a family member's free-text note into a household
// "ping" — {kind, emoji, message}. Used by the Pings sheet's "just type it"
// box. Auth: the caller must send a valid Supabase JWT (don't burn AI credits
// for strangers). Uses a small/fast model — this is a trivial mapping task.
//
// `?action=assistant` (folded in here because api/ is at Vercel Hobby's
// 12-function cap): the Home's "ask anything" bar. The model ONLY parses the
// request into an intent ({add_items | agenda | unknown} + slots); the app
// then carries it out with the user's OWN Supabase session, so RLS stays the
// boundary and nothing here writes household data with the service role.
import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { waitUntil } from '@vercel/functions'
import { createRemoteJWKSet, jwtVerify } from 'jose'

// Abuse ceiling only (migration 083) — NOT a product quota, and deliberately
// separate from the scanners' ai_scan_allowed free_monthly_cap. A household
// typing nudges all day wouldn't come close to this; it exists so a leaked JWT
// can't run up an AI bill. Metering problems fail OPEN — a real nudge is never
// blocked because the counter misbehaved.
const DAILY_CAP = 200
const HAIKU_RATE = { in: 1 / 1e6, out: 5 / 1e6 } // $/token, claude-haiku-4-5
function estCost(usage: any): number {
  const input = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0)
  return input * HAIKU_RATE.in + (usage?.output_tokens ?? 0) * HAIKU_RATE.out
}

const KINDS = ['help', 'omw', 'late', 'dinner', 'grab', 'love', 'custom'] as const

const PING_SCHEMA = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [...KINDS],
      description:
        "Closest ping kind: help=needs a hand, omw=on my way/heading home, late=running late, dinner=food/meal is ready, grab=asking someone to buy or bring something, love=affection or checking in, custom=anything else.",
    },
    emoji: { type: 'string', description: 'A single emoji that fits the message.' },
    message: {
      type: 'string',
      description:
        'A short household ping, at most ~6 words, in the SAME language as the input note. No quotes, no trailing punctuation.',
    },
  },
  required: ['kind', 'emoji', 'message'],
  additionalProperties: false,
}

// The Home assistant's parse: one structured-output call, no tools. "" / [] / 0
// stand in for "not given" so every field can stay required/non-null. The app
// carries each intent out itself (lib/assistant.ts) with the user's session.
const INTENTS = [
  'add_items',
  'list_items',
  'find_items',
  'check_items',
  'remove_items',
  'agenda',
  'add_event',
  'move_event',
  'remove_event',
  'edit_event',
  'find_event',
  'list_money',
  'fix_money',
  'remove_money',
  'pet_done',
  'pet_log',
  'pet_next',
  'pet_weight',
  'family_update',
  'birthdays',
  'where_is',
  'nudge_seen',
  'move_items',
  'clear_checked',
  'uncheck_items',
  'weather',
  'better_deal',
  'open_document',
  'day_summary',
  'add_money',
  'money_summary',
  'send_nudge',
  'pets_due',
  'family_info',
  'start_game',
  'undo_last',
  'open_app',
  'split_bill',
  'discount',
  'app_help',
  'create_list',
  'edit_item',
  'my_nudges',
  'ask_location',
  'free_check',
  'pet_who',
  'call_member',
  'days_until',
  'unknown',
] as const
const APPS = ['calendar', 'shopping', 'budget', 'pets', 'pings', 'location', 'family', 'docs', 'calc', 'frame', 'games', 'settings', '']
const GAMES = ['hangman', 'battleship', 'quiz', 'bingo', '']
const TOPICS = ['games', 'hangman', 'battleship', 'quiz', 'bingo', 'plus', 'families', 'roof', 'casa', 'other', '']
const RECURRENCES = ['none', 'daily', 'weekly', 'monthly', 'yearly']
const EVENT_KINDS = ['event', 'birthday', 'anniversary', 'renewal', 'other']
const PET_EVENT_TYPES = ['vet', 'vaccine', 'medication', 'grooming', 'other', '']
const PET_VIEWS = ['due', 'routine', 'overdue']
const FIELDS = ['phone', 'blood_type', 'height', 'weight', 'shoe_size', 'pants_size', 'shirt_size', 'allergies', 'birthday', '']
const ASSISTANT_SCHEMA = {
  type: 'object',
  properties: {
    intent: {
      type: 'string',
      enum: [...INTENTS],
      description: [
        'add_items = put things on a list — the household\'s lists are for anything: groceries at a store, chores ("tarefas"), a trip, school ("prova"). "põe estudar o capítulo 3 na lista de tarefas" is add_items with store "Tarefas". Running OUT of something is add_items: "acabou o leite", "o leite acabou", "we\'re out of milk", "se acabó la leche", "não tem mais café" → add it.',
        'move_items = move items that are already on a list to another list ("passa o leite pro Costco").',
        'clear_checked = clear / delete the done (checked) items from the lists or one list ("limpa os feitos", "limpa os comprados do Costco").',
        'uncheck_items = put a done item back as still to do ("desmarca o leite", "o leite eu não comprei ainda").',
        'list_items = asks what is on the lists (all of them, or one list), or HOW MANY items are left ("quantos itens faltam?", "how many things on the Costco list?").',
        'find_items = asks whether specific things are on the list ("is there coconut water on the list?", "tem leite na lista?").',
        'check_items = STATES items were bought / done ("já comprei o leite", "terminei a redação"). A question is never check_items, and "acabou o X" (ran out) is add_items, not check_items.',
        'remove_items = take items off the shopping list. ONLY shopping-list items: never when the user talks about a gasto / despesa / lançamento / expense / charge, or names a place that is not in KNOWN STORES but was just logged as an expense — that is remove_money.',
        'agenda = asks what is on the calendar for a day.',
        'add_event = schedule something on the calendar, including repeating events ("natação toda terça às 18h") and special dates (birthdays, anniversaries, renewals). A pet\'s vet / vaccine / grooming appointment on a FUTURE day (tomorrow or later: "agenda o veterinário da Lola sexta às 10") is add_event too, titled with the care and the pet ("Veterinário Lola"); the same thing TODAY or in the past is pet_log.',
        'edit_event = change an EXISTING event other than its day/time (a new time alone — "na verdade é às 16" — is move_event with that time): rename it, set its place or a note, add or remove a reminder, or make it repeat ("me lembra 1h antes do dentista", "põe o endereço na reunião", "repete todo mês" → recurrence monthly).',
        'find_event = asks WHEN a named event is, or how long until it ("quando é o próximo dentista?", "when is Ana\'s recital?", "quantos dias faltam pro aniversário da Ana?").',
        'move_event = move / reschedule / postpone an EXISTING calendar event to another day or time ("muda o dentista para amanhã", "muda o dentista do Pedro para sexta", "move it to Friday at 3", "passa a reunião de hoje pra quinta"). Never add_event or agenda for these. The day it is moved TO goes in new_date; `date` is only the day it is on NOW and stays "" unless that day is said ("a reunião de hoje" → today; "o dentista para sexta" → date ""). Needs a move word (muda, passa, move, adia, remarca, reschedule): a name with a day/time and no such word ("dentista sexta às 15h") is add_event, even when an event with that name exists.',
        'remove_event = delete / cancel / take off an EXISTING calendar event ("remove unha do calendário", "cancela o dentista de amanhã", "cancela a consulta da Ana amanhã", "delete the meeting"). Never remove_items for these: remove_items is only for shopping-list items.',
        'add_money = record money spent or received ("gastei 50 no mercado", "recebi o salário 3000").',
        'money_summary = asks how much was spent / is left / the balance — in total or in ONE category or on one thing ("quanto gastei com mercado esse mês?").',
        'list_money = asks to SEE the expenses/income themselves, as a list — "quais foram os últimos gastos?", "quais foram meus gastos esse mês?", "mostra os gastos de hoje", "what did I spend on this week?". "Quais foram / quais são / mostra / lista" = list_money; "quanto" = money_summary.',
        'fix_money = correct an expense/income already logged: a new total ("era 45, não 54", "muda o último gasto para 30"), or something to add or take off ("esqueci a gorjeta, foram mais 12", "põe 10% de gorjeta no gasto do restaurante", "faltou somar 8 reais", "tira 5 do último gasto"). Corrections usually follow an add_money earlier in the conversation: that entry is the one meant.',
        'remove_money = delete an expense/income already logged ("apaga o último gasto", "remove o gasto do Uber", "apaga esse gasto do Ford\'s Garage"). Spoken "pagar/paga o gasto" is a transcription slip of "apagar": nobody pays an expense they already logged, so it is remove_money.',
        'send_nudge = send a message to family members ("avisa o Léo que chego 19h"); set urgent for help / emergency.',
        'nudge_seen = asks who has seen / read the asker\'s latest nudge ("quem viu meu aviso?").',
        'pets_due = asks about the pets\' CARE ROUTINE or what is left: what a pet needs / what is due or left today ("o que a Lola precisa hoje?", "o que falta para os pets hoje?", "what\'s next for Chloe?", "a Chloe já comeu?") — daily routine items not done yet count; the whole routine ("quais são as rotinas da Lola?", "what is Chloe\'s routine?") is pet_view routine; anything late / overdue ("algum cuidado atrasado?", "tem algo atrasado dos cachorros?") is pet_view overdue. A yes/no question about SPECIFIC care ("a Chloe já comeu?", "já deram comida pra Lola?", "did anyone walk Chloe?") also returns in items the tasks it is about (see items).',
        'pet_done = STATES a pet routine task was done ("já dei comida pra Lola", "passeei com a Chloe", "marca a rotina das cachorras como feita"). A question is pets_due. "Everything / the routine" = the DAILY tasks only (see items).',
        'pet_log = RECORD a vet visit, vaccine, medication or grooming a pet of PETS had TODAY or on a past day — logging it, not scheduling it: "a Chloe tomou a antirrábica hoje, próxima em 1 ano", "a Lola tomou vacina hoje", "registra uma consulta da Lola", and also "marca uma consulta da Chloe (para) hoje" (said at the vet: marca = note it down). A pet named + today / a past day / no day → pet_log, never add_event; only a FUTURE day makes it add_event.',
        'pet_next = asks WHEN a pet\'s next vaccine / vet / medication / grooming / care is due ("quando é a próxima vacina da Lola?", "quais os próximos cuidados das cachorras?", "what care is coming up for the pets?").',
        'pet_weight = record a pet\'s weight ("a Lola está com 8 kg").',
        'family_info = asks a stored detail about a family member (shoe size, blood type, allergies, phone, birthday...). Age ("quantos anos tem a Marina?", "how old is Leo?") → field birthday. Everything about someone ("o que você sabe sobre o Nei?", "tell me about Sam") → field "" with the person.',
        'family_update = CHANGE a stored detail of a family member ("o Léo agora calça 34", "meu telefone mudou para ...").',
        'birthdays = asks about the coming birthdays / anniversaries in the family.',
        'where_is = asks where a family member is, or whether they arrived somewhere ("onde está a Ana?", "o Léo já chegou na escola?").',
        'weather = asks about the weather / rain / temperature for a day ("vai chover amanhã?").',
        'better_deal = compare package prices to see which is cheaper per unit ("2 L por 8 ou 3 L por 11, qual compensa?").',
        'open_document = open a stored family document ("abre o passaporte do Léo", "mostra o seguro do carro").',
        'day_summary = asks for an overview of the day ("resumo do meu dia", "o que tenho hoje no geral?"). A plain "what is on the calendar" is agenda.',
        'undo_last = asks to UNDO / take back what was just done ("desfaz isso", "desfaz", "volta atrás", "cancela o que você fez", "undo that", "deshaz eso"). Never remove_items / remove_event for these.',
        'start_game = wants to PLAY / start / open a room / create a match of a game — any phrasing: "começar um jogo de forca", "abre uma sala de batalha naval", "cria uma partida de perguntas e tortadas", "inicia uma partida de", "bora jogar", "vamos jogar", "quero jogar", "joga comigo", "uma rodada de", "let\'s play hangman", "start a battleship game", "open a quiz room", "empezar una partida de ahorcado", "abre una sala de", "vamos a jugar". The game may be named loosely ("o jogo da torta", "o da casinha", "o dos barcos"). With no game named, game "". Questions ABOUT a game (rules, which games exist) are app_help.',
        'open_app = asks to open a part of the app. Opening Money / a budget ("abre o orçamento deste mês", "abre o orçamento da casa de outubro", "open the groceries budget"): app budget, budget = the budget named ("" when none) and date = a day inside the period said ("deste mês" / "this month" = today; "de outubro" = the 1st of that month; "" when no period was said).',
        'split_bill = split a bill / restaurant check / total among people ("divide 58,71 em 3", "split the check").',
        'discount = the price after a percentage off ("quanto fica 80 com 30% de desconto").',
        'app_help = asks about One Roof ITSELF: what it can do, what a part or feature is, which games there are, how a game or feature works ("quais jogos tem no app?", "como funciona a forca?", "explica a batalha naval", "o que o Plus dá?", "o que você sabe fazer?"). Answered from the APP GUIDE.',
        'create_list = make a NEW, empty list ("cria uma lista Viagem", "nova lista de tarefas", "create a packing list"); its name goes in store. Adding items to a list (new or not) is add_items.',
        'edit_item = change the label / quantity of an item ALREADY on a list ("muda o leite para 2 leites", "troca maçã por pera", "make it 3 dozen eggs"): items = its EXACT label from OPEN ITEMS, title = the new label.',
        'my_nudges = asks whether there are nudges / messages / notices FOR the asker, or what the family sent ("tem algum aviso pra mim?", "alguém me mandou alguma coisa?", "any nudges for me?", "¿tengo avisos?"). Who saw the asker\'s OWN nudge is nudge_seen.',
        'ask_location = asks the app to REQUEST a member\'s current location / ask them to share or update it ("pede a localização do Léo", "pergunta pra Ana onde ela está", "ask Sam to share his location"). Just asking where someone is = where_is.',
        'free_check = asks whether someone is FREE / busy / available at a time or on a day, or who is free ("estou livre sexta à tarde?", "a Ana está ocupada amanhã às 15h?", "quem está livre sábado?", "am I free Tuesday morning?"). date = the day; time / end_time = the window when one is said (manhã 06:00–12:00, tarde 12:00–18:00, noite 18:00–23:00; "às 15h" = 15:00–16:00), else "". scope me ("estou livre?") / person (a member is named: "a Ana está ocupada?", "is Ana busy?" → scope person AND person = that member, MEMBERS spelling — never leave person "" then) / all ("quem está livre").',
        'pet_who = asks WHO did a pet\'s routine task today ("quem deu comida pra Lola?", "quem passeou com a Chloe?", "who fed the dog?"); items = the task names from PET TASKS meant ([] = any task).',
        'call_member = wants to phone a family member ("liga pro Léo", "call Ana", "llama a mamá").',
        'days_until = asks how many days / how long until a date that is NOT a calendar event of UPCOMING EVENTS ("quantos dias faltam pro Natal?", "how long until New Year?", "falta quanto para as férias de julho?"): date = that day (the next one coming), title = what it is, in the user language ("Natal"). For an event or a birthday in UPCOMING EVENTS use find_event.',
        'unknown = anything else.',
      ].join(' '),
    },
    then: {
      type: 'string',
      description:
        'ONLY when the request holds a SECOND, different task after the first ("põe leite no Costco E marca dentista sexta às 15h", "add eggs and remind Ana I am late"): that second task rewritten as a complete standalone request in the user language ("marca dentista sexta às 15h"). Several items for one list, or several details of one task, are ONE task: "". "" in every other case.',
    },
    items: {
      type: 'array',
      items: { type: 'string' },
      description:
        'add_items: each product as its own short item, capitalised, in the language the user said it ("Leite", "Óleo de cozinha"); keep a quantity the user said in the label ("2 Leites", "Ovos (30)"). ' +
        'move_items: the EXACT labels from OPEN ITEMS being moved. uncheck_items: the items as the user said them. ' +
        'pet_done: the EXACT task names from PET TASKS that were done (for the pet named), without the "daily:" / "care:" labels or the "(every N days)" note. ' +
        'pets_due: ONLY when the question asks whether specific care WAS DONE ("a Lola já comeu?", "já deram comida pra Chloe?", "alguém já passeou com a Lola?") — the EXACT task names from PET TASKS it is about, for the pet named, without the "daily:" / "care:" labels ("comeu / comida / fed" = every food task of that pet: "Comida", "Almoço", "Jantar", "Ração"); [] when it asks what is left / needed in general ("o que a Lola precisa hoje?"). ' +
        'Each pet\'s tasks come in two groups: "daily" = the daily routine (food, walk, water…) and "care" = care routines on an interval (medicine, flea pill, bath…). ' +
        'A request for EVERYTHING ("marca tudo", "todos os itens", "a rotina", "a rotina diária", "mark everything done", "all of today\'s routine", "marca todo") = ONLY the daily tasks — never a care task. ' +
        'A care task is included only when it is NAMED ("dei o remédio da Lola") or when the CARE group is asked for ("marca os cuidados como feitos", "the care routines are done", "los cuidados") — then only the care tasks, not the daily ones. ' +
        'find_items / check_items / remove_items: the EXACT labels from OPEN ITEMS that the user means — match by meaning in any language ' +
        '("coconut water" = "Agua de coco 🥥", "milk" = "Leite integral"); [] when nothing on the list matches. Empty otherwise.',
    },
    store: {
      type: 'string',
      description:
        'List intents (for move_items: the list to move TO): the LIST named — a store ("Costco") or any list ("Tarefas", "Viagem") — matched to KNOWN STORES (the household\'s lists) when it is the same one (return that exact spelling), else as written. A follow-up that points at the list of the conversation ("essa lista", "nela", "that list", "limpa essa lista" right after "o que tem no Costco?") = that list. A generic list ("lista de compras", "shopping list", "a lista", "mercado" without a name) is no particular list: return "". "" when none was named.',
    },
    scope: {
      type: 'string',
      enum: ['me', 'all', 'person'],
      description: 'agenda / free_check: me = the asker, all = everyone/the family, person = one named member. Default me.',
    },
    person: {
      type: 'string',
      description:
        'agenda (scope=person) / send_nudge (recipient) / family_info + family_update (whose detail) / add_event (whose event) / where_is / ask_location / call_member (who) / free_check (scope=person) / open_document (whose document): a member name exactly as in MEMBERS. "" = the asker for family_info, family_update and add_event, everyone for send_nudge, any member for open_document. ' +
        'move_event / remove_event / edit_event / find_event: WHOSE event the request names ("o dentista do Pedro" → "Pedro", "Sam\'s dentist" → "Sam", "a consulta da Ana" → "Ana") — the MEMBERS spelling when it is a member, else the first name EXACTLY as said (a child may not be a member — "Dentista Pedro" owned by Arthur is still person "Pedro"); NEVER replace the named person with the event\'s owner shown after the last "·". That name then stays out of `title`. "" when no one is named. ' +
        'money_summary / list_money (whose money): the ASKER\'s name for "meus gastos" / "quanto eu gastei" / "my expenses", the member named (MEMBERS spelling) for "gastos da Ana" / "Ana\'s"; "" for the whole household ("nossos", "da casa", "quanto gastamos", or no owner said).',
    },
    date: {
      type: 'string',
      description:
        'agenda / add_event / add_money / pet_log (the day it happened) / weather / day_summary: the day as YYYY-MM-DD resolved from TODAY ("amanhã", "sexta", "dia 12"). TODAY when no day was named. ' +
        'add_event for a birthday/anniversary: the next (or given) date of it. ' +
        'money_summary / list_money: a day INSIDE the period asked about — TODAY for the current one (the default); ' +
        '"mês passado" / "last month" = the same day one month back (2026-11-09 → 2026-10-09); "semana passada" = TODAY − 7; ' +
        '"ontem" = TODAY − 1; "em setembro" = the 15th of that month. A follow-up like "e no mês anterior?" goes one period back from the period of the previous answer. ' +
        'edit_event / find_event: the day the event is on when said, else "". ' +
        'move_event: the day the event is on NOW when the user said it (or it is clear from the conversation); "" when not said — never TODAY by default (the app finds the event itself). ' +
        'remove_event: the day the event is on when the user said one (or it is clear from the conversation); "" when not said.',
    },
    date_end: {
      type: 'string',
      description:
        'add_event: the LAST day of a multi-day event ("de sexta a domingo"); same as `date` otherwise. ' +
        'agenda: the LAST day (YYYY-MM-DD) when the question covers a period, not a day: "this month" → last day of this month, ' +
        '"this week" → the coming Sunday, "next weeks" / "próximas semanas" → 21 days after TODAY, "next 10 days" → TODAY + 10. ' +
        'For a period that includes today, `date` is TODAY (what is still coming). Same as `date` for a single day.',
    },
    time: {
      type: 'string',
      description: 'add_event: start time as HH:MM (24h) when said. move_event: the NEW start time when said ("para sexta às 10h" → "10:00", "move it to 3pm" → "15:00"). Else "".',
    },
    end_time: {
      type: 'string',
      description: 'add_event: end time as HH:MM (24h) when said, or start + the duration said ("das 14 às 16" → 16:00, "por 2 horas" from 14:00 → 16:00). "" otherwise.',
    },
    recurrence: {
      type: 'string',
      enum: RECURRENCES,
      description: 'add_event: how it repeats ("toda terça" = weekly, "todo dia" = daily, "todo mês" = monthly). Birthdays and anniversaries are yearly. none otherwise.',
    },
    event_kind: {
      type: 'string',
      enum: EVENT_KINDS,
      description: 'add_event: birthday / anniversary / renewal (insurance, passport, subscription expiring) / other special date; event for an ordinary appointment.',
    },
    location: { type: 'string', description: 'add_event / edit_event: the place or address said. "" otherwise.' },
    notes: { type: 'string', description: 'add_event / edit_event: a note the user asked to attach. "" otherwise.' },
    reminder: {
      type: 'number',
      description:
        'add_event / edit_event: minutes before to remind (60 = "1h antes", 1440 = "um dia antes", 0 = "na hora"). -1 when no reminder was mentioned; -2 when the user asked to REMOVE the reminder (edit_event).',
    },
    new_title: {
      type: 'string',
      description: 'edit_event: the new name when renaming. fix_money: the corrected description when it changed. "" otherwise.',
    },
    new_date: {
      type: 'string',
      description:
        'move_event: the day to move it TO, YYYY-MM-DD resolved from TODAY ("amanhã" = TODAY+1, "o próximo dia" = the day after `date`). Same as `date` when only the time changes. ' +
        'pet_log: the NEXT due date when said ("próxima em 1 ano" = `date` + 1 year, so 2026-11-09 → 2027-11-09; "reforço em 21 dias" = `date` + 21 days). "" otherwise.',
    },
    title: {
      type: 'string',
      description:
        'add_event: the event title ("Dentista", "Aniversário da Ana"). edit_item: the item\'s NEW label ("2 Leites"). days_until: what the day is ("Natal"). move_event / remove_event / edit_event / find_event: the event as the user names it, or as named earlier in the conversation for "it"/"that" ("" when it is the only one on that day). add_money: what it was ("Mercado", "Salário"). fix_money / remove_money: which entry, as said ("Uber", "Ford\'s Garage"), or as logged earlier in the conversation for "esse/that one"; "" = the last one the asker logged. Never "gorjeta"/"tip" or the correction itself. money_summary / list_money: a specific thing spent on that is NOT a category ("quanto gastei de Uber?" → "Uber", "farmácia"), else "". pet_log: what it was ("Antirrábica", "Consulta"). where_is: the place asked about ("o Léo já chegou na escola?" → "escola", "casa"), else "". open_document: the document meant, matched to DOCUMENTS by meaning in ANY language ("seguro da moto" / "motorcycle insurance" → "Insurance card (motorcycle) - front"); when several are the same thing in parts (front/back, page 1/2), the part they share ("Insurance card (motorcycle)"); not in DOCUMENTS → as said ("passaporte"). send_nudge: the message to send, in the user language, first person, short ("Chego às 19h"). "" otherwise.',
    },
    ref: {
      type: 'string',
      description:
        'move_event / remove_event / edit_event / find_event: the ref ("v3") of the event meant, from UPCOMING EVENTS (each line ends with whose it is) — including one named earlier in the conversation. When SEVERAL listed events fit (two "Dentista" for different people) and the request does not say whose or which day, "" (the app asks which). ' +
        'fix_money / remove_money: the ref ("e1") of the entry meant, from RECENT ENTRIES ("esse gasto" = the one just logged). "" when it is not listed or not sure.',
    },
    amount: {
      type: 'number',
      description: 'add_money: the amount. fix_money: the new TOTAL only when the user gave the final value ("era 45"); 0 when they said what to add or take off (that goes in delta / tip_pct) or only the description changed. pet_weight: the weight. split_bill: the bill total. discount: the original price. 0 otherwise.',
    },
    people: { type: 'number', description: 'split_bill: how many people share it (whole number). 0 when not said.' },
    split_mode: {
      type: 'string',
      enum: ['even', 'items', ''],
      description:
        'split_bill: even = "igual / equally / em partes iguais"; items = "por item / by what each ordered / per product"; ' +
        '"" when the user did not say how (the app then asks).',
    },
    tip_pct: {
      type: 'number',
      description: 'split_bill: tip percent when said ("com 20% de gorjeta"). fix_money: a tip percent to add on top of the logged value ("põe 10% de gorjeta"). Else 0.',
    },
    delta: {
      type: 'number',
      description: 'fix_money: an amount to ADD to the logged value ("esqueci a gorjeta de 12" = 12, "faltou 8" = 8), negative to take off ("tira 5" = -5). 0 otherwise.',
    },
    percent: { type: 'number', description: 'discount: the percent off (30 for "30%"). 0 otherwise.' },
    money_range: {
      type: 'string',
      enum: ['period', 'day', 'week', 'month'],
      description:
        'money_summary / list_money: the time span the user named, around `date`: day = "hoje" / "ontem" / "dia 5" / "today"; ' +
        'week = "essa semana" / "semana passada"; month = "esse mês" / "mês passado" / "em setembro"; ' +
        'period = no span named (the budget\'s own current period). add_money and everything else: period.',
    },
    money_sort: {
      type: 'string',
      enum: ['recent', 'largest'],
      description: 'list_money: largest when the biggest entries are asked for ("qual foi o maior gasto?", "os maiores gastos do mês", "biggest expenses"); recent otherwise and for every other intent.',
    },
    money_type: {
      type: 'string',
      enum: ['expense', 'income', 'all'],
      description:
        'add_money: spent = expense, received = income. money_summary / list_money: expense for "gastos / despesas / quanto gastei / expenses", ' +
        'income for "receitas / entradas / o que entrou / income", all for "lançamentos / movimentações / entries", the balance, or an OVERVIEW of the budget / the money in general — no word for spending or income alone ("como está o orçamento?", "como está o orçamento desse mês?", "como estamos de dinheiro?", "quanto sobrou?", "qual o saldo?", "how is the budget this month?", "¿cómo va el presupuesto?").',
    },
    budget: {
      type: 'string',
      description: 'add_money / money_summary / list_money / open_app: the budget named, matched to KNOWN BUDGETS (exact spelling). "" when none.',
    },
    category: {
      type: 'string',
      description: 'money_summary / list_money: the id from CATEGORIES when the user named a spending category ("mercado" = groceries, "restaurante" = dining). "" otherwise.',
    },
    pet_event_type: {
      type: 'string',
      enum: PET_EVENT_TYPES,
      description: 'pet_log / pet_next: vet = consultation/check-up, vaccine (any shot: antirrábica/rabies, V8/V10, gripe), medication (pills, flea/worm treatment), grooming (bath/haircut at a groomer), other. "" = any (pet_next).',
    },
    value: {
      type: 'string',
      description: 'family_update: the new value as said, with its unit when said ("34", "1,20 m", "O+", a phone number); birthday as YYYY-MM-DD. "" otherwise.',
    },
    urgent: { type: 'boolean', description: 'send_nudge: true for an emergency / asking for help / "urgente". false otherwise.' },
    deals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          price: { type: 'number' },
          size: { type: 'number' },
          label: { type: 'string', description: 'The option as said, short ("2 L por 8").' },
        },
        required: ['price', 'size', 'label'],
        additionalProperties: false,
      },
      description: 'better_deal: each option compared — its price and its size/quantity in the SAME unit across options (convert 500 g to 0.5 when the other is in kg). [] otherwise.',
    },
    pet: {
      type: 'string',
      description: 'pets_due / pet_done / pet_log / pet_next / pet_weight: the pet named, exactly as in PETS (fix transcription slips: "Cloe" = "Chloe"). "" = all pets ("os pets", "os bichos", "the pets"). ' +
        'pets_due / pet_next naming several pets ("a rotina da Lola e da Chloe"): all of them, comma-separated ("Lola, Chloe"). ' +
        'A species instead of a name ("as cachorras", "os cachorros", "the dogs", "los gatos"): every pet of that species in PETS, comma-separated, names only.',
    },
    pet_view: {
      type: 'string',
      enum: PET_VIEWS,
      description:
        'pets_due: due = what is still left / needed / next today (the default); routine = the whole routine asked for ("quais são as rotinas", "what is the routine", "cuál es la rutina"); overdue = only what is late ("atrasado", "overdue", "late", "vencido"). due for every other intent.',
    },
    field: { type: 'string', enum: FIELDS, description: 'family_info / family_update: which detail. "" otherwise.' },
    app: { type: 'string', enum: APPS, description: 'open_app: which part (budget = money, calc = utilities, frame = the photo frame / porta-retrato / slideshow, shopping = lists). "" otherwise.' },
    game: {
      type: 'string',
      enum: GAMES,
      description: 'start_game: which game — hangman (forca), battleship (batalha naval), quiz (Perguntas & Tortadas / buzzer quiz / perguntas / quiz / torta), bingo. "" otherwise.',
    },
    topic: {
      type: 'string',
      enum: TOPICS,
      description:
        'app_help: what it is about — games (which games / games in general), hangman (forca), battleship (batalha naval), quiz (Perguntas & Tortadas / buzzer quiz / perguntas / torta), bingo, plus, families (several families per account), roof (the voice assistant), casa (Modo Casa / home mode / using the app on a tablet or screen at home), other. "" otherwise.',
    },
    gap: {
      type: 'string',
      description:
        'unknown ONLY: what the user wanted, rewritten as a short generic task in ENGLISH for the app developers ' +
        '("move an event to another day", "set a medication reminder for a pet", "ask the weather"). ' +
        'ANONYMISE: no names, places, stores, amounts, dates, times or any personal detail. "" for every other intent.',
    },
    reply: {
      type: 'string',
      description:
        'agenda over a period: a short phrase naming it in the user language ("este mês", "this week", "nas próximas 3 semanas"). ' +
        'find_items: one short sentence in the user language answering the question, naming the store each match is on ' +
        '("Sim — Agua de coco está na lista do Costco.", "No, there is no coconut water on the list."). ' +
        'app_help: 1–3 short sentences in the user language answering from the APP GUIDE only (never invent a feature). Asked which games there are: name them and offer to explain the rules ("Quer que eu explique as regras de algum?"). Asked how ONE game works: one sentence on the idea — the app shows the full rules under it. ' +
        'unknown: one short, friendly sentence in the user language saying what you can do (shopping lists, calendar, money, nudges, pets, family details, where someone is, weather, documents, splitting a bill, discounts, and questions about the app and its games). Name every feature in the user language, never in English: nudges = "avisos" (pt) / "avisos" (es) — "nudge" is an English word Brazilians read as "nudes". "" otherwise.',
    },
  },
  required: [
    'intent',
    'then',
    'items',
    'store',
    'scope',
    'person',
    'date',
    'date_end',
    'time',
    'end_time',
    'recurrence',
    'event_kind',
    'location',
    'notes',
    'reminder',
    'new_title',
    'new_date',
    'title',
    'amount',
    'people',
    'split_mode',
    'tip_pct',
    'delta',
    'percent',
    'money_type',
    'money_sort',
    'money_range',
    'budget',
    'category',
    'pet_event_type',
    'value',
    'urgent',
    'deals',
    'pet',
    'pet_view',
    'field',
    'app',
    'game',
    'topic',
    'gap',
    'reply',
    'ref',
  ],
  additionalProperties: false,
}

// The same slots grouped by area: the model fills only the group of the
// intent it picked instead of all ~37 fields every time (shorter answer,
// less cross-talk between areas). Same descriptions as the flat schema;
// flattenGrouped() turns it back into the flat answer, so the app never
// sees the difference. Groups are the only optional keys (limit is 24).
// DEFAULT since 2026-11-09: eval 56/56 vs flat 54–56/56, ~45% fewer output
// tokens, and flat once ran past max_tokens (truncated JSON). Set Vercel env
// ASSISTANT_SCHEMA=flat to fall back.
const TOP = ['intent', 'then', 'date', 'person', 'title', 'ref', 'reply', 'gap']
const GROUPS: Record<string, { keys: string[]; for: string; note?: string }> = {
  shop: { keys: ['items', 'store'], for: 'add_items, move_items, clear_checked, uncheck_items, list_items, find_items, check_items, remove_items, create_list, edit_item' },
  // ORDER IS LATENCY: the answer is read only up to the intent's own group
  // (groupedCut), and the model writes every group before it. pet sat after
  // cal + money + calc, so "já deram comida pra Athena?" waited ~145 tokens
  // (~0.4 s) of other areas' defaults (2026-12-22); second, it costs calendar
  // and money requests ~30 tokens. Re-run the eval after any reorder.
  pet: {
    keys: ['pet', 'pet_view', 'items', 'pet_event_type', 'new_date', 'amount'],
    for: 'pets_due, pet_done, pet_log, pet_next, pet_weight, pet_who',
    note: 'Any shot (antirrábica, V10, rabies) is pet_event_type "vaccine", never "medication".',
  },
  cal: {
    keys: ['scope', 'date_end', 'time', 'end_time', 'recurrence', 'event_kind', 'location', 'notes', 'reminder', 'new_title', 'new_date'],
    for: 'agenda, add_event, edit_event, find_event, move_event, remove_event, free_check',
  },
  money: {
    keys: ['title', 'amount', 'money_type', 'money_sort', 'money_range', 'budget', 'category', 'new_title', 'delta', 'tip_pct'],
    for: 'add_money, money_summary, list_money, fix_money, remove_money, open_app (a budget named)',
  },
  calc: { keys: ['amount', 'people', 'split_mode', 'tip_pct', 'percent', 'deals'], for: 'split_bill, discount, better_deal' },
  family: { keys: ['field', 'value'], for: 'family_info, family_update' },
  nudge: { keys: ['urgent'], for: 'send_nudge' },
  open: { keys: ['app'], for: 'open_app' },
  game: { keys: ['game'], for: 'start_game' },
  help: { keys: ['topic'], for: 'app_help' },
}
const flatProps = ASSISTANT_SCHEMA.properties as Record<string, unknown>
const pick = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, flatProps[k]]))
const GROUPED_SCHEMA = {
  type: 'object',
  properties: {
    ...pick(TOP),
    ...Object.fromEntries(
      Object.entries(GROUPS).map(([g, def]) => [
        g,
        {
          type: 'object',
          description: `REQUIRED when intent is one of: ${def.for}. Omit for every other intent.${def.note ? ` ${def.note}` : ''}`,
          properties: pick(def.keys),
          required: def.keys,
          additionalProperties: false,
        },
      ]),
    ),
  },
  required: TOP,
  additionalProperties: false,
}

const ownGroup = (intent: unknown) => Object.entries(GROUPS).find(([, d]) => d.for.split(', ').includes(intent as string))?.[0]

/** Where a grouped answer that is still being written already holds all the
 *  app reads: the end of the intent's OWN group (the first group to close,
 *  for an intent that has none) — or -1. The model fills the other areas'
 *  groups with defaults most of the time (~350 output tokens where ~70 carry
 *  the answer; production logs, 2026-12-21), and every token is ~3 ms the
 *  family waits, so parseAssistant stops reading here. Groups come in schema
 *  order after the top-level fields, so only groups AFTER the own one are
 *  dropped — and those never override it (flattenGrouped). */
export function groupedCut(text: string): number {
  const intent = text.match(/"intent"\s*:\s*"([a-z_]+)"/)?.[1]
  if (!intent) return -1
  const own = ownGroup(intent)
  let depth = 0
  let inStr = false
  let esc = false
  let strStart = 0
  let lastKey = ''
  let group = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') {
        inStr = false
        if (depth === 1) lastKey = text.slice(strStart + 1, i)
      }
      continue
    }
    if (c === '"') {
      inStr = true
      strStart = i
    } else if (c === '{') {
      depth++
      if (depth === 2) group = lastKey
    } else if (c === '}') {
      depth--
      if (depth === 1 && group in GROUPS && (own ? group === own : true)) return i + 1
    }
  }
  return -1
}

/** Grouped answer → the flat shape (the intent's own group wins a shared key). */
export function flattenGrouped(raw: any): Record<string, any> {
  const flat: Record<string, any> = {}
  for (const k of TOP) flat[k] = raw?.[k]
  const own = ownGroup(raw?.intent)
  for (const g of Object.keys(GROUPS).filter((g) => g !== own).concat(own ? [own] : [])) {
    if (!raw?.[g] || typeof raw[g] !== 'object') continue
    // The model often fills groups that aren't the intent's: those only fill a
    // gap and never overwrite (review 2026-11-14 — another group's title beat
    // the top-level one). The intent's own group (merged last) wins, except an
    // empty string never wipes a value already set (money.title "" vs a
    // top-level title the model filled instead) — an empty value in the own
    // group DOES clear what another group filled ("move_event date "" = not
    // said" must beat an agenda group's today).
    const mine = g === own
    for (const [k, v] of Object.entries(raw[g])) {
      if (mine ? v !== '' || !TOP.includes(k) || flat[k] === undefined : flat[k] === undefined || flat[k] === '') flat[k] = v
    }
  }
  return flat
}
const HAIKU_55 = { id: 'claude-haiku-5-5', in: 0.1 / 1e6, out: 0.5 / 1e6 }
const ASSISTANT_CAP = 300
// Product quota (migration 089): free households get this many assistant
// requests per MEMBER per calendar month; Plus (and the signup trial) is
// unlimited. Separate from ASSISTANT_CAP, the per-household daily abuse ceiling.
const ASSISTANT_FREE_MONTHLY = 5

const str = (v: unknown, max = 60) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const strList = (v: unknown, n = 30, len = 80) =>
  Array.isArray(v) ? v.map((x) => str(x, len)).filter(Boolean).slice(0, n) : []

/** Log something the assistant couldn't do (migration 088). Best-effort:
 *  it must never fail the request. Old rows (>90 days) are pruned here. */
async function recordGap(
  db: any,
  household: string | null,
  g: { kind: 'unknown' | 'failed'; intent?: string; reason?: string; summary?: string; lang?: string },
  // Who asked and in what context (migration 119): codes only, never the words.
  who: { email?: string; body?: any } = {},
) {
  if (!db) return
  const b = who.body ?? {}
  const code = (v: unknown) => (typeof v === 'string' && /^[a-z_]{1,40}$/.test(v) ? v : '')
  try {
    await db.from('assistant_gaps').insert({
      user_email: who.email ?? null,
      via: b.via === 'voice' || b.via === 'typed' ? b.via : '',
      place: b.where === 'phone' || b.where === 'casa' ? b.where : '',
      screen: typeof b.screen === 'string' && /^\/[a-z0-9/_-]{0,40}$/.test(b.screen) ? b.screen : '',
      prev: code(b.prev),
      household_id: household,
      kind: g.kind,
      intent: (g.intent ?? '').slice(0, 40),
      reason: (g.reason ?? '').slice(0, 40),
      summary: (g.summary ?? '').slice(0, 160),
      lang: (g.lang ?? '').slice(0, 8),
    })
    await db
      .from('assistant_gaps')
      .delete()
      .lt('created_at', new Date(Date.now() - 90 * 86_400_000).toISOString())
  } catch {
    /* logging must never break the assistant */
  }
}

/** "Lola (dog), Aninha (dog)": the names the model returns, with the species
 *  when the app sent them (`petKinds`: "Lola = dog"). */
function petsLine(body: any): string {
  const names = strList(body?.pets, 15)
  const kinds = new Map<string, string>()
  for (const k of strList(body?.petKinds, 15)) {
    const [name, kind] = k.split('=').map((x) => x.trim())
    if (name && kind) kinds.set(name, kind)
  }
  return names.map((n) => (kinds.get(n) ? `${n} (${kinds.get(n)})` : n)).join(', ') || '(none)'
}

/** The request's context block (what the model may match against). */
const LANG_NAME: Record<string, string> = { pt: 'Portuguese (Brazil)', en: 'English', es: 'Spanish' }

function buildContext(body: any, today: string): string {
  return [
    `TODAY: ${today} (${str(body?.weekday, 20)})`,
    `APP LANGUAGE: ${LANG_NAME[str(body?.lang, 8)] ?? 'Portuguese (Brazil)'}`,
    `KNOWN STORES (the household's lists — stores or any list): ${strList(body?.stores).join(', ') || '(none yet)'}`,
    `MEMBERS: ${strList(body?.members, 15).join(', ') || '(unknown)'}`,
    `KNOWN BUDGETS: ${strList(body?.budgets, 15).join(', ') || '(none)'}`,
    // "Lola (dog)" when the app sends species — "as cachorras" = every dog.
    `PETS: ${petsLine(body)}`,
    `DOCUMENTS: ${strList(body?.documents, 60, 120).join(' | ') || '(none)'}`,
    // Each pet's routine — "Lola — daily: Comida, Passeio; care: Remédio (every 30 days)"
    // (1.6.2+; older apps send "Lola: Comida, Passeio") — pet_done returns these names.
    `PET TASKS: ${strList(body?.petTasks, 20, 400).join(' | ') || '(none)'}`,
    // Spending categories as "id = name" (built-ins + the household's own).
    `CATEGORIES: ${strList(body?.categories, 60).join(', ') || '(defaults)'}`,
    // What's still to buy, as "label @ store" — so questions and "I bought…"
    // resolve to real items whatever language either side is in.
    `OPEN ITEMS: ${strList(body?.openItems, 120).join(' | ') || '(the list is empty)'}`,
    // The latest money entries and the coming events, each with a short ref
    // ("e1", "v3") the model returns so the app acts on exactly that row.
    `RECENT ENTRIES: ${strList(body?.recentEntries, 12, 120).join(' | ') || '(none)'}`,
    `UPCOMING EVENTS: ${strList(body?.events, 40, 120).join(' | ') || '(none)'}`,
    `ASKER: ${str(body?.me, 40) || '(unknown)'}`,
  ].join('\n')
}

// What the assistant may say about the app itself (app_help). Keep it TRUE:
// the model answers from this and nothing else.
const APP_GUIDE =
  'APP GUIDE (One Roof — answer app_help from this only): ' +
  'Home: today\'s agenda and the assistant (typed, the mic, or "Oi Casa" (pt) / "Oye Casa" (es) / "Hey Roof" (en) by voice, a Plus feature). ' +
  'Apps: Calendar (events, birthdays, reminders; Google/Apple Calendar sync on Plus), Money (budgets, expenses and income, AI receipt scan), ' +
  'Lists (shared live; for groceries by store or anything — chores, a trip, school), Pets (daily routines, vet visits, vaccines, reminders), Documents (family vault; Face ID lock on Plus), ' +
  'Family (each member\'s profile: birthday, phone, sizes, allergies), Utilities (split a bill evenly or by item, better deal per unit, discount, printable cards, photo frame), ' +
  'Nudges — called "Avisos" in pt and es; never say "nudge(s)" in pt/es — (one-tap messages to the family, urgent ones too), Location (family map, places with arrival alerts, safety radius; iPhone only), Games. ' +
  'GAMES — played live, each person on their own phone, in two teams (Orange and Purple; Bingo has no teams); someone opens a room in Games, the others join and tap ready, the host starts: ' +
  '1) Hangman (Forca): one team picks a word from a category (the hint), the other team guesses letters, one person per turn; each wrong letter adds a piece of the house; ' +
  'guessing the word scores for the guessers, a finished house scores for the word team; teams swap every round. You can also SEND a hangman to one person to solve on their own. ' +
  '2) Battleship (Batalha naval): each team hides its fleet on its own sea; on your turn aim at the other team\'s sea and Fire; a hit shoots again, a miss passes the turn; sink the whole fleet to win. ' +
  '3) Perguntas & Tortadas (in Portuguese; "Buzzer quiz" in English): the same question shows on every phone; first to press the buzzer answers by voice or typing; a wrong answer is out for that question and the others can try; each right answer is a point for the team — and the losing side takes a cream pie in the face on screen (the one who got it wrong, or the other team when someone gets it right). ' +
  '4) Bingo: no teams, everyone gets their own card (75 balls, B-I-N-G-O, free centre); the globe spins and one ball comes out at a time, the same for everyone; you tap your own numbers — nothing is marked for you — and press BINGO first to win; the room is opened for a line (across, down or diagonal) or for the full card, at a calm, normal or fast pace; whoever opened the room can pause the draw. ' +
  'PLUS (One Roof Plus): unlimited AI scans, calendar sync, split by item, several and private budgets, up to 12 members (free: 4), Face ID on documents, the Roof voice, the assistant without a monthly limit, creating another family. ' +
  'MODO CASA (Home Mode): a spare device at home (an old phone, a tablet, a screen) becomes the family hub — the day, lists, pets, the money behind a PIN, and Roof by voice. Open one-roof-app.vercel.app on it and pair it from the phone: Settings › Modo Casa › Pair a device (type the code it shows or scan its QR). 30 days of everything free from the first device; then, without Plus, it only shows the day; Plus unlocks Roof, actions, the budget and more devices. ' +
  'FAMILIES: one account can be in up to 3 families (join with an invite code, free; create another needs a paid Plus).'

const SYSTEM =
  'You turn one request (typed, or spoken and transcribed — expect transcription slips) into a structured intent ' +
  'for a family organiser app. The household speaks Portuguese, English or Spanish, often mixing them. ' +
  'Never invent items or stores the user did not mean; for items already on the list, return their exact labels. ' +
  'The REQUEST may follow up on earlier turns: resolve "those", "it", "the first one", "remove the eggs", ' +
  '"and tomorrow?", "e para a Lola?" against the conversation, keeping whatever the user did not change ' +
  '(same store, same pet, same person, same period). Read the request in context: a word that makes no sense for ' +
  'the domain is usually a slip ("pagar o gasto" = "apagar o gasto"), and a follow-up about something just logged, ' +
  'scheduled or added stays in that same feature (an expense just logged is fixed/removed as money, never as a list item). ' +
  '"The user language" means the language the REQUEST is clearly written in; when the request is a word or two, a filler, ' +
  'a fragment, or could be either language, it means the APP LANGUAGE — and every reply is then in the APP LANGUAGE ' +
  '(the answer is read aloud in that language\'s voice). ' +
  'Spoken requests are sometimes CUT OFF mid-phrase ("marca uma consulta da", "add milk to the"): never fill the missing part ' +
  'with a guess — keep the intent and leave the slot that was cut off empty ("" / []), so the app asks.\n\n' +
  APP_GUIDE

export type SchemaVariant = 'flat' | 'grouped'

/** The assistant's model request — the ONE place its model settings live.
 *  Latency (review 2026-12-08, Vercel logs): ~18K of the ~20K input tokens
 *  are this fixed prefix (system + the output schema), so it is cached with
 *  a 1-HOUR TTL (owner, 2026-12-18: the first question after 5 quiet minutes
 *  paid ~1 s for a cache write; a 1 h write costs 2x instead of 1.25x) —
 *  follow-ups read it at 0.1x.
 *  No keep-warm cron on purpose (owner's call: not worth a fixed monthly
 *  cost for the first request of a quiet stretch, which still takes ~7 s
 *  while the schema's compiled grammar is cold). */
export function assistantRequest(userContent: string, variant: SchemaVariant, maxTokens = 1000) {
  return {
    model: HAIKU_55.id,
    max_tokens: maxTokens,
    // A slot-filling parse: no reasoning needed, and thinking would be most
    // of the bill. Disabled is accepted on Haiku 5.5 at effort <= high.
    thinking: { type: 'disabled' },
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [{ role: 'user', content: userContent }],
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: variant === 'grouped' ? GROUPED_SCHEMA : ASSISTANT_SCHEMA },
    },
  }
}

/** Parse one request. Pure apart from the model call: no auth, no metering,
 *  no logging — `assistant()` wraps it for the app, scripts/assistant-eval
 *  calls it directly. Returns the sanitised flat answer the app reads. */
export async function parseAssistant(
  body: any,
  variant: SchemaVariant = 'flat',
  client: Anthropic = new Anthropic(),
): Promise<{ out: Record<string, any>; gap: string; usage: any; cut: boolean }> {
  const text = str(body?.text, 400)
  const today = /^\d{4}-\d{2}-\d{2}$/.test(body?.today ?? '') ? body.today : new Date().toISOString().slice(0, 10)
  const context = buildContext(body, today)
  // The conversation so far (the sheet keeps it while it's open): each turn is
  // what was asked and a one-line account of what the app answered, so a
  // follow-up ("remove the milk", "and tomorrow?", "e a Lola?") can lean on it.
  const history = (Array.isArray(body?.history) ? body.history : [])
    .slice(-6)
    .map((h: any) => ({ q: str(h?.q, 300), a: str(h?.a, 600) }))
    .filter((h: { q: string }) => h.q)
  const convo = history.length
    ? `EARLIER IN THIS CONVERSATION (oldest first):\n${history
        .map((h: { q: string; a: string }) => `User: ${h.q}\nApp: ${h.a || '(done)'}`)
        .join('\n')}\n\n`
    : ''
  const answer = await askModel(client, assistantRequest(`${context}\n\n${convo}REQUEST: ${text}`, variant), variant === 'grouped')
  const raw = JSON.parse(answer.text)
  const p = variant === 'grouped' ? flattenGrouped(raw) : raw
  const intent = (INTENTS as readonly string[]).includes(p.intent) ? p.intent : 'unknown'
  const iso = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : today)
  const out = {
    intent,
    items: strList(p.items),
    store: str(p.store),
    scope: ['me', 'all', 'person'].includes(p.scope) ? p.scope : 'me',
    person: str(p.person),
    // remove_event without a day searches the coming weeks, so keep "".
    // Finding an existing event without a day searches the coming weeks, so keep "".
    date:
      ['remove_event', 'edit_event', 'find_event'].includes(intent) && !(typeof p.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.date))
        ? ''
        : iso(p.date),
    // Never before the start; capped at ~3 months so a stray answer can't
    // ask the phone to expand a year of recurring events.
    date_end: (() => {
      const start = iso(p.date)
      const end = typeof p.date_end === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.date_end) ? p.date_end : start
      const cap = new Date(start + 'T12:00:00Z')
      cap.setUTCDate(cap.getUTCDate() + 92)
      const capIso = cap.toISOString().slice(0, 10)
      return end < start ? start : end > capIso ? capIso : end
    })(),
    time: typeof p.time === 'string' && /^\d{1,2}:\d{2}$/.test(p.time) ? p.time.padStart(5, '0') : '',
    end_time: typeof p.end_time === 'string' && /^\d{1,2}:\d{2}$/.test(p.end_time) ? p.end_time.padStart(5, '0') : '',
    recurrence: RECURRENCES.includes(p.recurrence) ? p.recurrence : 'none',
    event_kind: EVENT_KINDS.includes(p.event_kind) ? p.event_kind : 'event',
    location: str(p.location, 160),
    notes: str(p.notes, 300),
    reminder: typeof p.reminder === 'number' && isFinite(p.reminder) && p.reminder >= -2 && p.reminder <= 40320 ? Math.round(p.reminder) : -1,
    new_title: str(p.new_title, 140),
    new_date: typeof p.new_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.new_date) ? p.new_date : '',
    title: str(p.title, 140),
    amount: typeof p.amount === 'number' && isFinite(p.amount) && p.amount > 0 ? Math.round(p.amount * 100) / 100 : 0,
    people: typeof p.people === 'number' && p.people >= 1 && p.people <= 50 ? Math.floor(p.people) : 0,
    split_mode: p.split_mode === 'even' || p.split_mode === 'items' ? p.split_mode : '',
    tip_pct: typeof p.tip_pct === 'number' && p.tip_pct > 0 && p.tip_pct <= 100 ? p.tip_pct : 0,
    delta: typeof p.delta === 'number' && isFinite(p.delta) && Math.abs(p.delta) <= 1e6 ? Math.round(p.delta * 100) / 100 : 0,
    percent: typeof p.percent === 'number' && p.percent > 0 && p.percent < 100 ? p.percent : 0,
    // 'all' only means something to money_summary / list_money (an older app
    // reads anything but 'income' as expense, which is right for add_money).
    money_type: p.money_type === 'income' ? 'income' : p.money_type === 'all' ? 'all' : 'expense',
    money_range: ['day', 'week', 'month'].includes(p.money_range) ? p.money_range : 'period',
    money_sort: p.money_sort === 'largest' ? 'largest' : 'recent',
    budget: str(p.budget),
    category: str(p.category, 60),
    pet_event_type: PET_EVENT_TYPES.includes(p.pet_event_type) ? p.pet_event_type : '',
    value: str(p.value, 80),
    urgent: p.urgent === true,
    deals: (Array.isArray(p.deals) ? p.deals : [])
      .filter((d: any) => typeof d?.price === 'number' && d.price > 0 && typeof d?.size === 'number' && d.size > 0)
      .slice(0, 6)
      .map((d: any) => ({ price: d.price, size: d.size, label: str(d.label, 40) })),
    pet: str(p.pet, 120),
    pet_view: PET_VIEWS.includes(p.pet_view) ? p.pet_view : 'due',
    field: FIELDS.includes(p.field) ? p.field : '',
    app: APPS.includes(p.app) ? p.app : '',
    game: GAMES.includes(p.game) ? p.game : '',
    topic: TOPICS.includes(p.topic) ? p.topic : '',
    reply: str(p.reply, intent === 'app_help' ? 420 : 240),
    ref: typeof p.ref === 'string' && /^[ev]\d{1,2}$/.test(p.ref) ? p.ref : '',
    // A second task in the same breath; the app asks it as its own request.
    then: str(p.then, 200),
  }
  if (intent === 'pet_done') out.items = petDoneScope(out.items, text, strList(body?.petTasks, 20, 400), out.pet)
  return { out, gap: intent === 'unknown' ? str(p.gap, 160) : '', usage: answer.usage, cut: answer.cut }
}

/** The model call, read as it is written: a grouped answer stops at
 *  groupedCut() instead of waiting for the defaults of every other area.
 *  `usage.output_tokens` is then an estimate (the stream is dropped before
 *  the API reports it). Anything unexpected about the stream itself falls
 *  back to the plain request, so the worst case is the old behaviour. */
async function askModel(client: Anthropic, request: any, early: boolean): Promise<{ text: string; usage: any; cut: boolean }> {
  let text = ''
  try {
    const stream: any = await client.messages.create({ ...request, stream: true })
    let usage: any = {}
    for await (const ev of stream) {
      if (ev?.type === 'message_start') usage = { ...(ev.message?.usage ?? {}) }
      else if (ev?.type === 'message_delta') usage = { ...usage, ...(ev.usage ?? {}) }
      else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        text += ev.delta.text
        if (!early || !ev.delta.text.includes('}')) continue
        const at = groupedCut(text)
        if (at < 0) continue
        const done = text.slice(0, at) + '}'
        try {
          const j = JSON.parse(done)
          if (!TOP.every((k) => k in j)) continue
        } catch {
          continue
        }
        try {
          stream.controller?.abort()
        } catch {
          /* already closed */
        }
        return { text: done, usage: { ...usage, output_tokens: Math.ceil(done.length / 3) }, cut: true }
      }
    }
    if (!text) throw new Error('no_answer')
    return { text, usage, cut: false }
  } catch (e) {
    if (e instanceof Anthropic.APIError || text) throw e
    const response = await client.messages.create(request)
    const block = response.content.find((b: any) => b.type === 'text')
    if (!block || block.type !== 'text') throw new Error('no_answer')
    return { text: block.text, usage: response.usage, cut: false }
  }
}

const foldText = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()

/** Owner, 2026-11-18: "marca tudo da rotina diária como feito" ticked the
 *  dogs' medicine and other care routines too. "Everything" means the DAILY
 *  routine; a care (interval) task is ticked only when it is named or the care
 *  group is asked for ("os cuidados") — and then the daily ones stay out
 *  unless they were asked for too. Needs the grouped PET TASKS lines
 *  ("Lola — daily: …; care: …"); an older app's plain lines are left alone. */
export function petDoneScope(items: string[], text: string, petTasks: string[], pet = ''): string[] {
  const daily = new Set<string>()
  const care = new Set<string>()
  // Care task names as written, per pet (for "marca os cuidados da Lola").
  const carePer = new Map<string, string[]>()
  for (const line of petTasks) {
    const owner = foldText(line.split(/\s+—\s+|:/)[0] ?? '')
    for (const part of line.split(';')) {
      const m = part.match(/\b(daily|care):\s*(.+)$/i)
      if (!m) continue
      for (const raw of m[2].split(',')) {
        const name = foldText(raw.replace(/\(.*?\)/g, ''))
        if (!name) continue
        if (m[1].toLowerCase() === 'care') {
          care.add(name)
          carePer.set(owner, [...(carePer.get(owner) ?? []), raw.replace(/\(.*?\)/g, '').trim()])
        } else daily.add(name)
      }
    }
  }
  if (!care.size) return items
  const said = foldText(text)
  const named = (n: string) => said.includes(n)
  const careGroup = /\bcuidados?\b|\bcare\b/.test(said)
  const dailyGroup = /\brotinas?\b|\broutines?\b|\brutinas?\b|\bdiari[ao]s?\b|\bdaily\b/.test(said)
  const kept = items.filter((it) => {
    const n = foldText(it)
    if (care.has(n)) return named(n) || careGroup
    if (daily.has(n) && careGroup && !dailyGroup) return named(n)
    return true
  })
  // The care GROUP was asked for ("os cuidados da Lola") with no care task
  // named: tick every care routine of the pets named (every pet when none was).
  if (careGroup && !dailyGroup && ![...care].some(named)) {
    const names = foldText(pet).split(/\s*(?:,|&|\+|\s(?:e|and|y)\s)\s*/).filter(Boolean)
    const pick = [...carePer.entries()].filter(([owner]) => !names.length || names.includes(owner)).flatMap(([, list]) => list)
    return [...new Set(pick)]
  }
  return kept
}

/** Apps up to 1.6.1 send "Lola: Comida, Remédio" with no daily/care split,
 *  so "marca tudo" ticked the medicine too: rebuild the grouped lines here. */
async function regroupPetTasks(db: any, household: string | null, body: any): Promise<any> {
  if (!db || !household) return body
  try {
    // pet_care_tasks has no household_id: it hangs off pets.
    const pr = await db.from('pets').select('id, name').eq('household_id', household)
    const ids = ((pr.data ?? []) as { id: string }[]).map((x) => x.id)
    const tr = ids.length
      ? await db.from('pet_care_tasks').select('pet_id, title, kind, interval_days, sort_order').in('pet_id', ids).order('sort_order')
      : { data: [] }
    const tasks = (tr.data ?? []) as { pet_id: string; title: string; kind: string; interval_days: number | null }[]
    const lines = ((pr.data ?? []) as { id: string; name: string }[])
      .map((pet) => {
        const mine = tasks.filter((x) => x.pet_id === pet.id)
        const daily = mine.filter((x) => x.kind !== 'interval').map((x) => x.title)
        const care = mine.filter((x) => x.kind === 'interval').map((x) => (x.interval_days ? `${x.title} (every ${x.interval_days} days)` : x.title))
        const parts = [daily.length ? `daily: ${daily.join(', ')}` : '', care.length ? `care: ${care.join(', ')}` : ''].filter(Boolean)
        return parts.length ? `${pet.name} — ${parts.join('; ')}` : ''
      })
      .filter(Boolean)
    return lines.length ? { ...body, petTasks: lines } : body
  } catch {
    return body /* keep what the app sent */
  }
}

// Someone just told "no" (the daily ceiling, the free month used up): their
// next requests wait for the checks again instead of starting the model with
// them, so a refused account cannot keep spending. Per warm instance.
const refusedUntil = new Map<string, number>()
const REFUSED_MS = 60_000

/** The Home assistant. Latency (logs of 2026-12-21: ~0.6 s of every request
 *  was spent AROUND the model): the model starts at once and the household
 *  lookup, the abuse ceiling and the free-plan quota run WHILE it works; the
 *  answer leaves before the counting, which finishes in waitUntil. A request
 *  the checks refuse still gets its 429 / 402 — its model answer is dropped
 *  (and its cost recorded). */
async function assistant(body: any, db: any, householdP: Promise<string | null>, res: any, email: string, started: number) {
  const rpcData = async (fn: string, args: Record<string, unknown>) => {
    try {
      const { data, error } = await db.rpc(fn, args)
      return error ? null : data
    } catch {
      return null
    }
  }
  // Metering is best-effort and fails OPEN: only an EXPLICIT "no" blocks.
  // Free plan: ASSISTANT_FREE_MONTHLY a month per member.
  const checksP = (async () => {
    const household = await householdP
    if (!db || !household) return { household, gate: null as any, quota: null as any }
    const [gate, quota] = await Promise.all([
      rpcData('ai_light_allowed', { p_household: household, p_kind: 'assistant', p_cap: ASSISTANT_CAP }),
      rpcData('assistant_quota', { p_household: household, p_email: email, p_cap: ASSISTANT_FREE_MONTHLY }),
    ])
    return { household, gate, quota }
  })()
  const refusal = (c: { gate: any; quota: any }) =>
    c.gate && c.gate.allowed === false
      ? { status: 429, body: { error: 'paused' } }
      : c.quota && c.quota.allowed === false && c.quota.reason !== 'no_household'
        ? { status: 402, body: { error: 'assistant_limit', used: c.quota.used ?? ASSISTANT_FREE_MONTHLY, cap: ASSISTANT_FREE_MONTHLY } }
        : null
  const refuse = (r: { status: number; body: unknown }) => {
    if (refusedUntil.size > 500) refusedUntil.clear()
    refusedUntil.set(email, Date.now() + REFUSED_MS)
    return res.status(r.status).json(r.body)
  }
  const costOf = (u: any) =>
    // Cache reads bill at a tenth, cache writes (1-hour TTL) at twice the input rate.
    ((u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) * 0.1 + (u?.cache_creation_input_tokens ?? 0) * 2) * HAIKU_55.in +
    (u?.output_tokens ?? 0) * HAIKU_55.out
  const record = async (household: string | null, cost: number) => {
    if (!db || !household) return
    try {
      await db.rpc('ai_light_record', { p_household: household, p_kind: 'assistant', p_cost: cost })
    } catch {
      /* metering write failure must not break a good response */
    }
  }
  try {
    // The checks come FIRST only for an account refused a moment ago, and for
    // an old app whose pet tasks must be regrouped (that needs the household).
    const tasksSent = strList(body?.petTasks, 20, 400)
    const legacyTasks = tasksSent.length > 0 && !tasksSent.some((l) => /\b(daily|care):/.test(l))
    if (legacyTasks || (refusedUntil.get(email) ?? 0) > Date.now()) {
      const c = await checksP
      const r = refusal(c)
      if (r) return refuse(r)
      if (legacyTasks) body = await regroupPetTasks(db, c.household, body)
    }
    const t0 = Date.now()
    const modelP = parseAssistant(body, process.env.ASSISTANT_SCHEMA === 'flat' ? 'flat' : 'grouped')
    modelP.catch(() => {}) // awaited below; never an unhandled rejection
    const checks = await checksP
    const checksMs = Date.now() - started
    const r = refusal(checks)
    if (r) {
      waitUntil(modelP.then((m) => record(checks.household, costOf(m.usage))).catch(() => {}))
      return refuse(r)
    }
    const { household, quota } = checks
    const { out, gap, usage, cut } = await modelP
    // How long the understanding took — the number that decides how voice
    // feels. `pre` = before the model started, `checks` = when the checks were
    // in (both from the start of the request), `cut` = the answer was read
    // only as far as the app needs (then `out` is an estimate).
    console.log(JSON.stringify({
      roof_ms: Date.now() - t0,
      intent: out.intent,
      in: (usage as any)?.input_tokens ?? 0,
      cr: (usage as any)?.cache_read_input_tokens ?? 0,
      cw: (usage as any)?.cache_creation_input_tokens ?? 0,
      out: (usage as any)?.output_tokens ?? 0,
      cut: cut ? 1 : 0,
      pre: t0 - started,
      checks: checksMs,
      total: Date.now() - started,
    }))
    // Where the member stands (free plan only). Not understood = not counted
    // against the free month (owner, 2026-11-17). The count itself is written
    // after the answer has left, so `used` is the number read before + 1.
    const counted = out.intent !== 'unknown'
    const q = !db || !quota ? null : quota.plus ? { plus: true } : { used: (quota.used ?? 0) + (counted ? 1 : 0), cap: ASSISTANT_FREE_MONTHLY }
    waitUntil(
      Promise.all([
        counted && db && quota ? Promise.resolve(db.rpc('assistant_use', { p_email: email })).catch(() => null) : null,
        record(household, costOf(usage)),
        // The model's anonymised rewrite only — never `text` (see migration 088).
        out.intent === 'unknown' ? recordGap(db, household, { kind: 'unknown', summary: gap, lang: str(body?.lang, 8) }, { email, body }) : null,
      ]).catch(() => {}),
    )
    return res.status(200).json(q ? { ...out, quota: q } : out)
  } catch (err: any) {
    if (err instanceof Anthropic.APIError && /credit balance|billing/i.test(err.message ?? '')) {
      return res.status(502).json({ error: 'out_of_credits' })
    }
    return res.status(502).json({ error: 'failed' })
  }
}

// ── Roof's voice ─────────────────────────────────────────────────────────────
// Chosen by ear in a blind test (owner, 2026-11-12): Thalita Multilingual —
// standard-tier price, and being multilingual it says "Roof" properly.
const ROOF_VOICES: Record<string, string> = {
  pt: 'pt-BR-ThalitaMultilingualNeural',
  en: 'en-US-AvaMultilingualNeural',
  es: 'es-MX-DaliaMultilingualNeural',
}
const XML_LANG: Record<string, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-MX' }
const SPEAK_MAX = 400 // characters per reply — Roof keeps it short
const VOICE_DAILY_CAP = 400 // per household per day, abuse ceiling
const VOICE_USD_PER_CHAR = 16 / 1e6 // Azure neural, pay-as-you-go estimate

function speakable(raw: string): string {
  return raw
    .replace(/[\p{Extended_Pictographic}️‍]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SPEAK_MAX)
}
const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

const voiceRefusedUntil = new Map<string, number>()
async function speak(body: any, db: any, household: string | null, res: any) {
  const key = process.env.AZURE_SPEECH_KEY
  const region = process.env.AZURE_SPEECH_REGION || 'eastus'
  if (!key) return res.status(503).json({ error: 'voice_off' })
  const lang = ROOF_VOICES[body?.lang] ? body.lang : 'pt'
  // "Nudges" is the app's English name; read aloud in pt it sounds like
  // "nudes" (owner, 2026-12-18). The pt/es name is "Avisos".
  const raw = speakable(typeof body?.text === 'string' ? body.text : '')
  const text = lang === 'en' ? raw : raw.replace(/\bnudges\b/gi, 'avisos').replace(/\bnudge\b/gi, 'aviso')
  if (!text) return res.status(400).json({ error: 'Missing text' })

  if (!db) return res.status(503).json({ error: 'voice_off' })
  if (!household) return res.status(403).json({ error: 'no_household' })
  // Azure starts AT ONCE, while the plan and the ceiling are checked (round
  // 3, 2026-12-21: the gate was ~115 ms of silence before every reply). A
  // refused household's audio is dropped, and for the next minute its
  // requests wait for the checks first, so "no" costs one synthesis at most.
  const t0 = Date.now()
  const ssml =
    `<speak version='1.0' xml:lang='${XML_LANG[lang]}' xmlns='http://www.w3.org/2001/10/synthesis'>` +
    `<voice name='${ROOF_VOICES[lang]}'><lang xml:lang='${XML_LANG[lang]}'>${xmlEscape(text)}</lang></voice></speak>`
  const synth = () =>
    fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'oneroof',
      },
      body: ssml,
    })
  const eager = !((voiceRefusedUntil.get(household) ?? 0) > Date.now())
  const early = eager ? synth() : null
  early?.catch(() => null)
  const [{ data: plus, error: plusErr }, { data: gate, error: gateErr }] = await Promise.all([
    db.rpc('household_is_plus', { p_household: household }),
    db.rpc('ai_light_allowed', { p_household: household, p_kind: 'voice', p_cap: VOICE_DAILY_CAP }),
  ])
  // Fails CLOSED: the voice is a paid Azure call, so a broken plan check
  // must not hand it to everyone.
  const paused = !gateErr && gate && gate.allowed === false
  if (plusErr || plus !== true || paused) {
    if (voiceRefusedUntil.size > 500) voiceRefusedUntil.clear()
    voiceRefusedUntil.set(household, Date.now() + REFUSED_MS)
    void early?.then((r) => r.body?.cancel()).catch(() => null)
    if (plusErr || plus !== true) return res.status(plusErr ? 503 : 402).json({ error: plusErr ? 'plan_check' : 'plus_required' })
    return res.status(429).json({ error: 'paused' })
  }
  const tGate = Date.now()

  // Counted after the answer left (waitUntil). A failed synthesis is counted
  // too — it's an abuse ceiling and a cost estimate, and failures are rare.
  waitUntil(Promise.resolve(db.rpc('ai_light_record', { p_household: household, p_kind: 'voice', p_cost: text.length * VOICE_USD_PER_CHAR })).catch(() => null))
  try {
    const r = await (early ?? synth())
    if (!r.ok) {
      // Azure's own status + reason, so a dead voice says WHY in the Vercel
      // logs (quota 429/403, bad key 401, region 404…). It went silent for
      // days in 2026-12 with nothing logged. Never logs the key or the text.
      const why = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)
      console.error(JSON.stringify({ voice_error: r.status, region, reason: why || r.statusText }))
      return res.status(502).json({ error: 'voice_failed', status: r.status })
    }
    // `stream`: the MP3 goes out as Azure makes it, so the first word plays
    // before the last one exists. Apps that don't ask get the JSON as before.
    if (body?.stream === true && r.body) {
      res.status(200)
      res.setHeader('Content-Type', 'audio/mpeg')
      res.setHeader('Cache-Control', 'no-store')
      const reader = r.body.getReader()
      let first = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!first) first = Date.now()
        res.write(Buffer.from(value))
      }
      res.end()
      console.log(JSON.stringify({ voice_ms: Date.now() - t0, first_ms: (first || Date.now()) - t0, gate_ms: tGate - t0, chars: text.length, stream: 1 }))
      return
    }
    const audio = Buffer.from(await r.arrayBuffer()).toString('base64')
    console.log(JSON.stringify({ voice_ms: Date.now() - t0, gate_ms: tGate - t0, chars: text.length }))
    return res.status(200).json({ audio, format: 'mp3' })
  } catch (e) {
    console.error(JSON.stringify({ voice_error: 'fetch', region, reason: String((e as Error)?.message ?? e).slice(0, 200) }))
    if (res.headersSent) return res.end()
    return res.status(502).json({ error: 'voice_failed' })
  }
}

// Modo Casa on Android (2026-12-18): the request after "Oi Casa" / a tap is
// recorded by the PAGE (no Chrome recogniser — every start of that one plays a
// system beep) and transcribed here. 16 kHz mono 16-bit WAV, base64. Plus only,
// like the voice; metered as kind 'stt'.
const STT_LANG: Record<string, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-MX' }
const STT_MAX_BYTES = 16000 * 2 * 15 + 44 // 15 s
const STT_DAILY_CAP = 600 // per household per day, abuse ceiling
const STT_USD_PER_SEC = 1 / 3600 // Azure standard, pay-as-you-go estimate

async function listen(body: any, db: any, household: string | null, res: any) {
  const key = process.env.AZURE_SPEECH_KEY
  const region = process.env.AZURE_SPEECH_REGION || 'eastus'
  if (!key || !db) return res.status(503).json({ error: 'stt_off' })
  if (!household) return res.status(403).json({ error: 'no_household' })
  const b64 = typeof body?.audio === 'string' ? body.audio : ''
  const wav = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0)
  if (wav.length < 44 + 3200 || wav.length > STT_MAX_BYTES || wav.toString('ascii', 0, 4) !== 'RIFF') {
    return res.status(400).json({ error: 'bad_audio' })
  }
  const lang = STT_LANG[body?.lang] ? body.lang : 'pt'
  const t0 = Date.now()
  const [{ data: plus, error: plusErr }, { data: gate, error: gateErr }] = await Promise.all([
    db.rpc('household_is_plus', { p_household: household }),
    db.rpc('ai_light_allowed', { p_household: household, p_kind: 'stt', p_cap: STT_DAILY_CAP }),
  ])
  // Fails CLOSED, like the voice: a paid Azure call.
  if (plusErr || plus !== true) return res.status(plusErr ? 503 : 402).json({ error: plusErr ? 'plan_check' : 'plus_required' })
  if (!gateErr && gate && gate.allowed === false) return res.status(429).json({ error: 'paused' })
  const secs = (wav.length - 44) / 32000
  const metered = Promise.resolve(db.rpc('ai_light_record', { p_household: household, p_kind: 'stt', p_cost: secs * STT_USD_PER_SEC })).catch(() => null)
  try {
    const r = await fetch(
      `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${STT_LANG[lang]}&format=simple&profanity=raw`,
      {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key,
          'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
          Accept: 'application/json',
        },
        body: wav,
      },
    )
    if (!r.ok) {
      const why = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)
      console.error(JSON.stringify({ stt_error: r.status, region, reason: why || r.statusText }))
      await metered
      return res.status(502).json({ error: 'stt_failed', status: r.status })
    }
    const j: any = await r.json().catch(() => null)
    await metered
    const text = j?.RecognitionStatus === 'Success' && typeof j.DisplayText === 'string' ? j.DisplayText : ''
    // Never logs the words.
    console.log(JSON.stringify({ stt_ms: Date.now() - t0, secs: Math.round(secs * 10) / 10, status: j?.RecognitionStatus ?? null }))
    return res.status(200).json({ text })
  } catch (e) {
    console.error(JSON.stringify({ stt_error: 'fetch', region, reason: String((e as Error)?.message ?? e).slice(0, 200) }))
    await metered
    return res.status(502).json({ error: 'stt_failed' })
  }
}

// Live transcription (Android Modo Casa, 2026-12-18): the tablet streams the
// request straight to Azure while it's spoken, so the text is ready ~0.3 s
// after the last word instead of record → upload → transcribe (~3 s). This
// hands out a 10-minute Azure token (never the key) — one per request, Plus
// only, under the same 'stt' ceiling, metered at a nominal STT_TOKEN_SECS.
const STT_TOKEN_SECS = 8

async function sttToken(db: any, household: string | null, res: any) {
  const key = process.env.AZURE_SPEECH_KEY
  const region = process.env.AZURE_SPEECH_REGION || 'eastus'
  if (!key || !db) return res.status(503).json({ error: 'stt_off' })
  if (!household) return res.status(403).json({ error: 'no_household' })
  const t0 = Date.now()
  const [{ data: plus, error: plusErr }, { data: gate, error: gateErr }] = await Promise.all([
    db.rpc('household_is_plus', { p_household: household }),
    db.rpc('ai_light_allowed', { p_household: household, p_kind: 'stt', p_cap: STT_DAILY_CAP }),
  ])
  if (plusErr || plus !== true) return res.status(plusErr ? 503 : 402).json({ error: plusErr ? 'plan_check' : 'plus_required' })
  if (!gateErr && gate && gate.allowed === false) return res.status(429).json({ error: 'paused' })
  const metered = Promise.resolve(
    db.rpc('ai_light_record', { p_household: household, p_kind: 'stt', p_cost: STT_TOKEN_SECS * STT_USD_PER_SEC }),
  ).catch(() => null)
  try {
    const r = await fetch(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Length': '0' },
    })
    await metered
    if (!r.ok) {
      const why = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)
      console.error(JSON.stringify({ stt_error: r.status, region, reason: why || r.statusText, token: true }))
      return res.status(502).json({ error: 'stt_failed' })
    }
    const token = await r.text()
    console.log(JSON.stringify({ stt_token_ms: Date.now() - t0 }))
    return res.status(200).json({ token, region })
  } catch (e) {
    console.error(JSON.stringify({ stt_error: 'fetch', region, reason: String((e as Error)?.message ?? e).slice(0, 200), token: true }))
    await metered
    return res.status(502).json({ error: 'stt_failed' })
  }
}

// Roof warm-up (owner, 2026-12-18): the first question after a quiet spell
// paid the prompt-cache write (~1 s) and, after ~24 h, the output schema's
// grammar compile (~5 s). Plus apps call this when they open / come back to
// the foreground (at most every ~50 min per device), so the family's first
// real question finds both warm. A tiny real request on the SAME prefix
// (system + schema) — ~$0.004 per warm-up. Not a cron: no fixed cost.
async function warmAssistant(db: any, household: string | null, res: any) {
  if (!db || !process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'off' })
  if (!household) return res.status(403).json({ error: 'no_household' })
  const { data: plus, error: plusErr } = await db.rpc('household_is_plus', { p_household: household })
  if (plusErr || plus !== true) return res.status(plusErr ? 503 : 402).json({ error: plusErr ? 'plan_check' : 'plus_required' })
  const t0 = Date.now()
  try {
    const variant: SchemaVariant = process.env.ASSISTANT_SCHEMA === 'flat' ? 'flat' : 'grouped'
    const r: any = await new Anthropic().messages.create(assistantRequest('REQUEST: oi', variant, 64) as any)
    const u = r?.usage ?? {}
    const cost =
      ((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) * 0.1 + (u.cache_creation_input_tokens ?? 0) * 2) * HAIKU_55.in +
      (u.output_tokens ?? 0) * HAIKU_55.out
    await Promise.resolve(db.rpc('ai_light_record', { p_household: household, p_kind: 'assistant', p_cost: cost })).catch(() => null)
    console.log(JSON.stringify({ warm_ms: Date.now() - t0, cr: u.cache_read_input_tokens ?? 0, cw: u.cache_creation_input_tokens ?? 0 }))
    return res.status(200).json({ ok: true })
  } catch (e) {
    console.error(JSON.stringify({ warm_error: String((e as Error)?.message ?? e).slice(0, 200) }))
    return res.status(502).json({ error: 'warm_failed' })
  }
}

/** The `email` claim of a JWT, UNVERIFIED — only used to start the household
 *  lookup while /auth/v1/user verifies the token; the result is used only
 *  when the verified email matches. */
function claimedEmail(token: string): string | null {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return typeof p?.email === 'string' && p.email ? p.email : null
  } catch {
    return null
  }
}

// A Supabase session token is verified HERE, against the project's published
// signing keys (cached in memory by jose), instead of a round trip to
// /auth/v1/user on every request. A token this cannot verify (an older HS256
// one, the keys unreachable) still goes to Supabase, as before. Trade-off: a
// session signed out or a user deleted is accepted until its token expires
// (an hour at most); household membership is still read live on each request.
let supabaseKeys: ReturnType<typeof createRemoteJWKSet> | null = null
async function verifiedEmail(token: string, supabaseUrl: string, anonKey: string): Promise<string | null> {
  try {
    supabaseKeys ??= createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`))
    const { payload } = await jwtVerify(token, supabaseKeys, { issuer: `${supabaseUrl}/auth/v1`, audience: 'authenticated' })
    if (typeof payload.email === 'string' && payload.email) return payload.email
  } catch {
    /* not verifiable here → ask Supabase */
  }
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } })
    if (!r.ok) return null
    const email = (await r.json())?.email
    return typeof email === 'string' && email ? email : null
  } catch {
    return null
  }
}

async function householdOf(db: any, email: string): Promise<string | null> {
  try {
    const { data } = await db.from('allowed_users').select('household_id').eq('email', email).maybeSingle()
    return data?.household_id ?? null
  } catch {
    return null
  }
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY
  const token = (req.headers.authorization ?? '').replace(/^Bearer /, '')
  if (!supabaseUrl || !anonKey || !token) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const db = serviceKey ? createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } }) : null
  // The household lookup starts on the token's (unverified) email claim while
  // the token is verified; its answer counts only if the verified email is the
  // same (latency review 2026-12-08). Verifying is local since 2026-12-21.
  const started = Date.now()
  const claimed = claimedEmail(token)
  const guessed: Promise<string | null> = db && claimed ? householdOf(db, claimed) : Promise.resolve(null)
  guessed.catch(() => {})
  const email = await verifiedEmail(token, supabaseUrl, anonKey)
  if (!email) return res.status(401).json({ error: 'Unauthorized' })
  const householdP: Promise<string | null> = !db ? Promise.resolve(null) : claimed === email ? guessed : householdOf(db, email)

  // Roof's parse: the model starts now, the household and the limits are
  // checked while it works (see `assistant`).
  if (req.query?.action === 'assistant') {
    const asked = req.body?.text
    if (!asked || typeof asked !== 'string' || !asked.trim()) return res.status(400).json({ error: 'Missing text' })
    if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'AI pings are not configured.' })
    return assistant(req.body, db, householdP, res, email, started)
  }
  const household = await householdP

  // The app reports an understood-but-failed request: intent + reason code
  // ONLY (no text ever comes here). Needs no AI, so it skips the AI checks.
  if (req.query?.action === 'assistant-gap') {
    const code = (v: unknown) => (typeof v === 'string' && /^[a-z_]{1,40}$/.test(v) ? v : '')
    await recordGap(db, household, { kind: 'failed', intent: code(req.body?.intent), reason: code(req.body?.reason), lang: code(req.body?.lang) }, { email, body: req.body })
    return res.status(200).json({ ok: true })
  }

  // Roof's spoken replies (owner, 2026-11): text → Azure neural voice (MP3,
  // base64). Plus only (the signup trial counts). Lives here because the
  // Vercel plan is at its function cap. Metered as kind 'voice'.
  if (req.query?.action === 'speak') return speak(req.body, db, household, res)
  // Modo Casa on Android: a recorded request → text (Azure STT). See `listen`.
  if (req.query?.action === 'listen') return listen(req.body, db, household, res)
  if (req.query?.action === 'stt-token') return sttToken(db, household, res)
  if (req.query?.action === 'assistant-warm') return warmAssistant(db, household, res)

  const { text } = req.body ?? {}
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Missing text' })
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'AI pings are not configured.' })
  }

  // Cost metering (best-effort, fails OPEN): the service-role-only ceiling is
  // checked before spending. Only an EXPLICIT "no" blocks.
  let gate: any = null
  if (db && household) {
    try {
      const { data, error } = await db.rpc('ai_light_allowed', { p_household: household, p_kind: 'nudge', p_cap: DAILY_CAP })
      gate = error ? null : data
    } catch {
      gate = null
    }
  }
  if (gate && gate.allowed === false) {
    return res.status(429).json({ error: 'AI nudges are paused for now — try a preset.' })
  }

  try {
    const client = new Anthropic()
    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 256,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: [
                'Convert this short note from a family member into a household "ping" —',
                'a quick ping the rest of the household will see on their phones.',
                'Pick the closest kind, a fitting single emoji, and a concise message',
                'in the SAME language as the note.',
                '',
                `Note: ${text.trim().slice(0, 280)}`,
              ].join('\n'),
            },
          ],
        },
      ],
      output_config: {
        format: { type: 'json_schema', schema: PING_SCHEMA },
      },
    })

    if (db && household) {
      try {
        await db.rpc('ai_light_record', {
          p_household: household,
          p_kind: 'nudge',
          p_cost: estCost(response.usage),
        })
      } catch {
        /* metering write failure must not break a good response */
      }
    }

    const block = response.content.find((b) => b.type === 'text')
    if (!block || block.type !== 'text') {
      return res.status(502).json({ error: 'Could not build the ping.' })
    }
    const parsed = JSON.parse(block.text)
    return res.status(200).json({
      kind: typeof parsed.kind === 'string' ? parsed.kind : 'custom',
      emoji: (typeof parsed.emoji === 'string' && parsed.emoji.trim()) || '📣',
      message: (typeof parsed.message === 'string' && parsed.message.trim()) || text.trim(),
    })
  } catch (err: any) {
    if (err instanceof Anthropic.APIError && /credit balance|billing/i.test(err.message ?? '')) {
      return res.status(502).json({ error: 'AI is paused — out of credits.' })
    }
    return res.status(502).json({ error: 'Could not build the ping — try a preset.' })
  }
}
