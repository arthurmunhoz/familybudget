// When a spoken request may stop being listened to BEFORE the usual pause
// (SPEECH_SETTLE_MS). Pure, no imports — pinned by __tests__/assistantEarly.
//
// The usual pause is long on purpose: people stop mid-request to think
// ("marca o dentista… sexta às dez"), and a WRITE made from half a sentence
// is a wrong event, a wrong expense. So only QUESTIONS may end early, and only
// once the answer to exactly those words is already understood: if the person
// did go on, nothing was changed — they see an answer and say the rest.
import { looksCut } from './assistantGuard'

/** Never sooner than this after the last word, whatever was understood. */
export const EARLY_SETTLE_MS = 900

/** Intents that only READ and show the answer in the sheet. Left out on
 *  purpose: everything that writes, everything that leaves the sheet
 *  (open_app, open_document, start_game, call_member), and the calculators
 *  (their numbers often come after a pause). */
const QUESTIONS = new Set([
  'list_items', 'find_items',
  'agenda', 'find_event', 'birthdays', 'day_summary', 'free_check', 'days_until',
  'money_summary', 'list_money',
  'pets_due', 'pet_next', 'pet_who',
  'family_info', 'where_is', 'weather',
  'nudge_seen', 'my_nudges',
])

/** True when listening may end at EARLY_SETTLE_MS for this understood request. */
export function mayEndEarly(intentName: string | undefined, text: string): boolean {
  return !!intentName && QUESTIONS.has(intentName) && !looksCut(text)
}
