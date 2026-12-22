// Requests so plain they need no model (round 3 of the Roof latency work,
// 2026-12-21): "o que tem na lista de compras?" was the most asked thing in
// the logs and still paid a server round trip. ONLY whole-sentence matches —
// anything with one word more goes to the server as before. Kept identical
// to src/casa/quick.ts (the Modo Casa copy).

const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** The whole shopping list, read out. */
const WHOLE_LIST: RegExp[] = [
  // pt
  /^(?:me (?:mostra|diz|fala) )?(?:o que|oque|que) (?:tem|ha|falta|temos)(?: (?:pra|para) comprar)? (?:na|em)(?: minha| nossa)? lista(?: de compras| d[eo] mercado)?$/,
  /^(?:o que|oque|que) (?:tem|ha|falta|precisa|precisamos|temos)(?: que)? (?:pra |para )?comprar$/,
  /^(?:mostra|mostrar|le|ler|leia)(?: pra mim| para mim)? a(?: minha| nossa)? lista(?: de compras| d[eo] mercado)?$/,
  /^(?:a )?lista de compras$/,
  // en
  /^what(?:s| is) on (?:the|my|our) (?:shopping |grocery )?list$/,
  /^what do (?:we|i) (?:need|have) to buy$/,
  /^(?:show|read)(?: me)? (?:the|my|our) (?:shopping |grocery )?list$/,
  /^(?:the )?(?:shopping|grocery) list$/,
  // es
  /^(?:que|que cosas) (?:hay|falta|tenemos) en (?:la|mi|nuestra) lista(?: de (?:compras|la compra|super|mercado))?$/,
  /^que (?:hay|falta|tenemos) que comprar$/,
  /^(?:muestrame|lee|leeme) (?:la|mi|nuestra) lista(?: de (?:compras|la compra))?$/,
  /^(?:la )?lista de (?:compras|la compra)$/,
]

/** One named list: the capture must be a list the household has. */
const NAMED_LIST: RegExp[] = [
  /^(?:o que|oque|que) (?:tem|ha|falta|temos) (?:na|em) lista (?:d[oae]s? )?(.+)$/,
  /^what(?:s| is) on the (.+) list$/,
  /^(?:que|que cosas) (?:hay|falta|tenemos) en la lista (?:de(?:l)? )?(.+)$/,
]

export type Quick = { intent: 'list_items'; store: string }

/** `lists`: the household's list names. Null = ask the server. */
export function quickIntent(text: string, lists: string[]): Quick | null {
  const q = plain(text)
  if (!q || q.length > 80) return null
  if (WHOLE_LIST.some((r) => r.test(q))) return { intent: 'list_items', store: '' }
  for (const r of NAMED_LIST) {
    const m = r.exec(q)
    if (!m) continue
    const hit = lists.find((l) => plain(l) === m[1])
    if (hit) return { intent: 'list_items', store: hit }
  }
  return null
}

/** Two transcripts are the same words (case, accents and punctuation apart)? */
export const sameWords = (a: string, b: string): boolean => plain(a) === plain(b)
export const wordCount = (s: string): number => (plain(s) ? plain(s).split(' ').length : 0)
