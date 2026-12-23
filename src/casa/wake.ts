// "Ei Roof" on the home device. Ported (not imported) from
// mobile/src/lib/roofWake.ts — keep the word lists and the regexes in step
// with it. The browser's own SpeechRecognition (webkitSpeechRecognition)
// runs continuously; we watch its words for the call, then the same session
// keeps going and what follows is the request.

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const CALL_STRONG = '(?:ei|hey|hei|ey|ai|oi|hay|oye|rei|eai|ok|okay|eu|hej|ola|hola)'
const CALL_WEAK = '(?:e|a)'
const SOUNDS_LIKE = '(?:r|rr|h)(?:u|o|ou|oo)(?:f|ff|ph|v|b)(?:e|i|y|o|u|a|ie|io|ia|ey)?s?'
const NAME =
  '(?:roof|roofs|roofe|ruf|ruff|ruffe|rufe|rufi|rufo|rufu|rufy|ruffy|rufus|ruth|rute|roofy|roofie|rouf|rof|rofe|rough|ruv|ru|rou|hoof|hoofe|huf|hufe|hufi|hufo|houf|uf|ufe|ufi)'
// "Oi Casa" (pt) / "Oye Casa" (es) — owner, 2026-11-13: "Roof" with a
// Brazilian or Spanish accent (the R, "Rúfi") kept being missed; "casa" sounds
// the same in every accent. Only right after a greeting, since "casa" alone
// is an everyday word ("vou pra casa"). English keeps "Hey Roof".
const CASA_CALL = '(?:oi|oii|oie|ei|hey|ola|oye|hola|e ai)'
// How Azure writes a quick "Casa" (the tablet, 2026-12-18: "Oi cas." closed
// Roof on a real call).
const CASA_WORD = '(?:casa|cas|cass|cassa|caza|kasa|kaza|kas|gasa|casas)'
const WAKE = new RegExp(
  // A bare name at the very start counts too: Chrome's pt-BR recogniser often
  // drops the "Ei" and writes just "Rufi…" (owner, 2026-11-13).
  `(?:^|\\s)(?:${CALL_STRONG}\\s+(?:${NAME}|${SOUNDS_LIKE})|${CALL_WEAK}\\s+${NAME})(?:\\s|$)|^(?:roof|rufi|rufe|rufy|roofie|roofy)(?:\\s|$)|(?:^|\\s)${CASA_CALL}\\s+${CASA_WORD}(?:\\s|$)`,
)

/** Did a transcript hear the "Oi Casa" call itself (any greeting + "casa")?
 *  Android's on-device spotter opens Roof; Azure's transcript of the same
 *  audio must agree before a request is acted on (a synthetic chat opened
 *  Roof and nearly booked "visitar a vovó", 2026-12-18). */
const CASA_ONLY = new RegExp(`(?:^|\\s)${CASA_CALL}\\s+${CASA_WORD}(?:\\s|$)`)
export const heardCasaCall = (text: string): boolean => CASA_ONLY.test(fold(text))

/** Nothing but (the start of) the call: "", "Oi", "Oi ca", "Oi, Casa." —
 *  not worth showing as the request, and not the request starting yet. */
const CALL_ONLY = new RegExp(`^(?:${CASA_CALL}(?:\\s+(?:${CASA_WORD}|c|ca|k|ka))?)?$`)
export const isJustCall = (text: string): boolean => CALL_ONLY.test(fold(text))

const FILLERS = new Set(['er', 'err', 'erm', 'uh', 'uhh', 'um', 'umm', 'hum', 'hm', 'hmm', 'ah', 'ahn', 'eh', 'e', 'a', 'o', 'oh', 'ai', 'ei', 'hey', 'ok', 'okay', 'roof', 'ne', 'tipo', 'entao', 'bom'])

/** `text` with only filler words → '' (nothing to send); else `text`. */
export function meaningfulRequest(text: string): string {
  const words = fold(text).split(' ').filter(Boolean)
  return words.some((w) => !FILLERS.has(w)) ? text.trim() : ''
}

const BYE_WORDS = new Set([
  'obrigado', 'obrigada', 'obrigadao', 'brigado', 'brigada', 'valeu', 'vlw', 'falou', 'tchau', 'tchauzinho', 'ate', 'mais', 'logo',
  'depois', 'amanha', 'so', 'isso', 'e', 'era', 'nada', 'muito', 'mto', 'roof', 'ei', 'ok', 'beleza', 'blz', 'otimo', 'perfeito',
  'show', 'certo', 'entao', 'por', 'hoje', 'tudo', 'tranquilo', 'de', 'fechou', 'maravilha', 'brigadao', 'ta', 'bom', 'okay',
  'thanks', 'thank', 'you', 'thx', 'bye', 'goodbye', 'see', 'later', 'that', 'thats', 's', 'all', 'great', 'cool', 'perfect', 'got', 'it',
  'so', 'much', 'for', 'now', 'cheers', 'hey',
  // never mind (owner, 2026-11-14: "nada não, obrigado" kept listening)
  'nao', 'precisa', 'deixa', 'pra', 'la', 'quieto', 'esquece', 'obg', 'no', 'nothing', 'never', 'mind', 'nevermind', 'nah', 'nope',
  'olvidalo', 'dejalo', 'mas',
  'gracias', 'adios', 'hasta', 'luego', 'pronto', 'eso', 'es', 'todo', 'chao', 'vale', 'perfecto', 'genial', 'oye',
])
const BYE_CORE = /\b(fechou|maravilha|ok|okay|brigadao|obrigad[oa]|obrigadao|brigad[oa]|valeu|vlw|falou|tchau|tchauzinho|ate (mais|logo|amanha|depois)|so isso|era so isso|e isso|thanks|thank you|thx|bye|goodbye|see you|that s all|thats all|gracias|adios|hasta (luego|pronto)|eso es todo|chao|nada|nao precisa|deixa (pra la|quieto)|esquece|obg|no thanks|nevermind|never mind|nothing|nah|nope|olvidalo|dejalo)\b/

/** Is `text` only thanks / a goodbye (pt, en or es)? */
export function isGoodbye(text: string): boolean {
  const f = fold(text)
  if (!f || !BYE_CORE.test(f)) return false
  return f.split(' ').every((w) => BYE_WORDS.has(w))
}

/** The wake phrase in `heard`? What came AFTER it (maybe ''), or null. */
export function afterWake(heard: string): string | null {
  const f = fold(heard)
  const m = WAKE.exec(f)
  if (!m) return null
  const n = f.slice(0, m.index + m[0].length).trim().split(' ').length
  const words = heard.trim().split(/\s+/)
  let seen = 0
  let i = 0
  while (i < words.length && seen < n) {
    if (fold(words[i])) seen++
    i++
  }
  return meaningfulRequest(
    words
      .slice(i)
      .join(' ')
      .replace(/^[\s,.;:!?-]+/, '')
      .trim(),
  )
}

/** Does `heard` END like the start of a call ("Ei…", "Hey Ru…")? */
export function soundsLikeCalling(heard: string): boolean {
  const w = fold(heard).split(' ').filter(Boolean)
  const last = w[w.length - 1] ?? ''
  const prev = w[w.length - 2] ?? ''
  const strong = new RegExp(`^${CALL_STRONG}$`)
  if (strong.test(last)) return true
  return strong.test(prev) && /^(r|h|u|o|c)/.test(last)
}

// ── the recogniser ───────────────────────────────────────────────────────────

/* Minimal typing for the Web Speech API (not in lib.dom for every TS). */
interface SRAlternative {
  transcript: string
}
interface SRResult {
  isFinal: boolean
  length: number
  [i: number]: SRAlternative
}
interface SREvent {
  resultIndex: number
  results: { length: number; [i: number]: SRResult }
}
interface SR {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((e: SREvent) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  onstart: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

function SRClass(): (new () => SR) | null {
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

export const speechSupported = (): boolean => !!SRClass()
/** "Oi Casa" (always listening) is offered everywhere EXCEPT Android: Chrome
 *  there ends a session after ~5 s of silence and each restart plays a system
 *  beep a page can't mute (a pair every ~6 s in a quiet room — owner,
 *  2026-12-17). Tap-to-talk still uses the recogniser there. */
export const wakeWordSupported = (): boolean =>
  typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent)

/* Chrome on Android: its `continuous` mode keeps adding results that REPEAT
 * what was already heard ("adicionar", "adicionar iogurte", "adicionar iogurte
 * na lista"…), each flagged final — joined, a tablet sent "adicionar adicionar
 * adicionar … iogurte na lista de compras" (owner, 2026-12-17). `joinResults`
 * collapses those. Do NOT switch Android to one-shot sessions to fix it:
 * Android plays a system beep on EVERY recogniser start, which a page can't
 * mute, so one session per utterance beeped after everything said in the room
 * (tried and reverted the same day). Keep sessions long; restarts = beeps. */

/** Joins a session's result stretches, dropping a stretch that only repeats
 *  or extends the text so far (a newer, longer reading replaces the older). */
export function joinResults(parts: string[]): string {
  let acc: string[] = []
  for (const raw of parts) {
    const words = raw.trim().split(/\s+/).filter(Boolean)
    if (!words.length) continue
    const a = acc.map(fold)
    const b = words.map(fold)
    const startsWith = (x: string[], y: string[]) => y.length <= x.length && y.every((w, i) => x[i] === w)
    if (startsWith(b, a)) acc = words // the new stretch re-reads all of it, and more
    else if (startsWith(a, b)) continue // an older, shorter reading of the start
    else acc = acc.concat(words)
  }
  return acc.join(' ')
}

export type EarsState = 'off' | 'waiting' | 'hearing' | 'capturing' | 'unsupported' | 'denied'

export interface EarsHandlers {
  /** The call was heard: open listening (the chime is the caller's).
   *  `quiet`: heard but not confirmed yet (LocalEars) — no chime until
   *  `onWakeConfirmed`; `onWakeCancelled` = it wasn't the call, close quietly. */
  onWake: (quiet?: boolean) => void
  onWakeConfirmed?: () => void
  onWakeCancelled?: () => void
  /** What has been said for the request so far. */
  onHeard: (text: string) => void
  /** A pause after words (or ~7 s of nothing): the request ('' = nothing). */
  onDone: (request: string) => void
  onState: (s: EarsState) => void
  /** What the wake listener is hearing (no call in it yet) — shown faintly on
   *  the dock so a missed "Ei Roof" can be seen and the spellings tuned. */
  onRaw?: (text: string) => void
}

const LANGS: Record<string, string> = { en: 'en-US', pt: 'pt-BR', es: 'es-ES' }

/**
 * One continuous recogniser for both jobs:
 *  - 'wake'    watch for "Ei Roof" (and what follows it)
 *  - 'capture' everything said is the request (tap-to-talk, follow-ups)
 *  - 'paused'  hear nothing (Roof is talking; the panel is typed in)
 * It restarts itself when the browser ends a session, with back-off on errors.
 */
export class RoofEars {
  private rec: SR | null = null
  private running = false
  private wantOn = false
  private mode: 'wake' | 'capture' | 'paused' = 'paused'
  private wakeArmed = true
  private scanFrom = 0
  private results: string[] = []
  private finals: boolean[] = []
  private woke = false
  private req = ''
  private settle: ReturnType<typeof setTimeout> | null = null
  private restart: ReturnType<typeof setTimeout> | null = null
  private hearingOff: ReturnType<typeof setTimeout> | null = null
  private fails = 0
  private denied = false
  // Opera (and Brave) ship a webkitSpeechRecognition that starts fine but never
  // hears a word: every session ends in an error ('network') with no result.
  // A few of those before ANY result → this browser can't do it; say so
  // instead of showing "Say 'Oi Casa'" over a deaf loop (owner, 2026-11-28).
  private heardAny = false
  private deadErrs = 0
  private broken = false
  private lang: string
  private h: EarsHandlers

  constructor(lang: string, handlers: EarsHandlers) {
    this.lang = lang
    this.h = handlers
  }

  setHandlers(h: EarsHandlers) {
    this.h = h
  }

  setLang(lang: string) {
    if (lang === this.lang) return
    this.lang = lang
    if (this.running) this.recycle()
  }

  /** Listen for "Ei Roof" (armed) or only when asked to capture (disarmed). */
  setWake(armed: boolean) {
    this.wakeArmed = armed
    if (this.mode === 'wake' || this.mode === 'paused') {
      this.mode = armed ? 'wake' : 'paused'
      this.ensure()
    }
    this.emitState()
  }

  /** Everything said from now on is the request. */
  capture() {
    this.clearSettle()
    this.mode = 'capture'
    this.woke = true
    this.req = ''
    this.scanFrom = this.results.length
    this.ensure()
    // Nothing at all for a while → done with nothing.
    this.settle = setTimeout(() => this.fire(), 8000)
    this.emitState()
  }

  /** Stop capturing; back to waiting for the call (or silent). */
  release() {
    this.clearSettle()
    this.woke = false
    this.req = ''
    this.mode = this.wakeArmed ? 'wake' : 'paused'
    this.scanFrom = this.results.length
    this.ensure()
    this.emitState()
  }

  /** Hear nothing for now (Roof speaking). */
  pause() {
    this.clearSettle()
    this.woke = false
    this.mode = 'paused'
    this.scanFrom = this.results.length
    this.emitState()
  }

  /** Back from the background: start again if we should be on. */
  wakeUp() {
    this.fails = 0
    if (this.broken) {
      this.broken = false
      this.deadErrs = 0
    }
    this.ensure()
  }

  dispose() {
    this.wantOn = false
    this.clearSettle()
    if (this.restart) clearTimeout(this.restart)
    if (this.hearingOff) clearTimeout(this.hearingOff)
    this.stopRec()
  }

  get state(): EarsState {
    if (!SRClass() || this.broken) return 'unsupported'
    if (this.denied) return 'denied'
    if (this.mode === 'capture') return 'capturing'
    // A restart between two browser sessions is still waiting: reading it as
    // 'off' flicked the dock's line to "Tap to talk" on every restart.
    if (this.mode === 'wake' && (this.running || this.restart)) return this.hearingOff ? 'hearing' : 'waiting'
    return 'off'
  }

  private emitState() {
    this.h.onState(this.state)
  }

  private clearSettle() {
    if (this.settle) clearTimeout(this.settle)
    this.settle = null
  }

  private ensure() {
    const need = this.mode !== 'paused' || this.wakeArmed
    this.wantOn = need && !this.broken
    if (this.wantOn && !this.running) this.begin()
  }

  private recycle() {
    this.stopRec()
    this.scheduleRestart(200)
  }

  private stopRec() {
    if (!this.rec) return
    const r = this.rec
    this.rec = null
    this.running = false
    r.onresult = r.onerror = r.onend = r.onstart = null
    try {
      r.abort()
    } catch {
      /* already stopped */
    }
  }

  private begin() {
    const C = SRClass()
    if (!C || this.running || !this.wantOn) return
    if (document.visibilityState === 'hidden') return
    const rec = new C()
    rec.lang = LANGS[this.lang] ?? 'pt-BR'
    rec.continuous = true
    rec.interimResults = true
    rec.maxAlternatives = 3
    this.results = []
    this.finals = []
    this.scanFrom = 0
    rec.onresult = (e) => this.onResult(e)
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.denied = true
        this.wantOn = false
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
        this.fails++
        if (!this.heardAny && ++this.deadErrs >= 3) {
          this.broken = true
          this.wantOn = false
        }
      }
    }
    rec.onend = () => {
      this.running = false
      this.rec = null
      if (this.mode === 'capture' && this.req) this.fire()
      this.emitState()
      if (this.wantOn && !this.denied) this.scheduleRestart(this.fails > 4 ? 15000 : 400 + this.fails * 600)
    }
    this.rec = rec
    try {
      rec.start()
      this.running = true
      this.denied = false
    } catch {
      this.running = false
      this.rec = null
      this.fails++
      this.scheduleRestart(1500)
    }
    this.emitState()
  }

  private scheduleRestart(ms: number) {
    if (this.restart) return
    this.restart = setTimeout(() => {
      this.restart = null
      this.begin()
    }, ms)
  }

  private onResult(e: SREvent) {
    this.fails = 0
    this.heardAny = true
    for (let i = e.resultIndex; i < e.results.length; i++) {
      this.results[i] = e.results[i][0]?.transcript ?? ''
      this.finals[i] = e.results[i].isFinal
    }
    this.results.length = e.results.length
    const heard = joinResults(this.results.slice(this.scanFrom))
    if (this.mode === 'paused') return

    if (this.mode === 'wake' && !this.woke) {
      let after = afterWake(heard)
      // The recogniser's other guesses for the latest stretch may hold the call.
      if (after === null) {
        const last = e.results[e.results.length - 1]
        for (let k = 1; k < (last?.length ?? 0) && after === null; k++) after = afterWake(last[k]?.transcript ?? '')
      }
      if (after === null) this.h.onRaw?.(heard)
      if (after === null) {
        if (soundsLikeCalling(heard)) {
          if (this.hearingOff) clearTimeout(this.hearingOff)
          this.hearingOff = setTimeout(() => {
            this.hearingOff = null
            this.emitState()
          }, 1600)
          this.emitState()
        }
        // Keep the scan window short: drop final stretches that held no call
        // (all but the last one, in case the call straddles two).
        let lastFinal = -1
        for (let i = this.scanFrom; i < this.results.length; i++) if (this.finals[i]) lastFinal = i
        if (lastFinal > this.scanFrom) this.scanFrom = lastFinal
        return
      }
      if (this.hearingOff) clearTimeout(this.hearingOff)
      this.hearingOff = null
      this.woke = true
      this.mode = 'capture'
      this.req = after
      this.h.onWake()
      this.emitState()
    } else {
      this.req = afterWake(heard) ?? meaningfulRequest(heard)
    }
    this.h.onHeard(this.req)
    this.clearSettle()
    const allFinal = this.finals.slice(this.scanFrom).every(Boolean)
    this.settle = setTimeout(() => this.fire(), this.req ? (allFinal ? 900 : 1500) : 7000)
  }

  private fire() {
    this.clearSettle()
    const req = this.req
    this.woke = false
    this.req = ''
    this.mode = 'paused'
    this.scanFrom = this.results.length
    this.emitState()
    this.h.onDone(req)
  }
}
