// Roof's ears on ANDROID (owner, 2026-12-18). Chrome's recogniser there plays
// a system beep on every start — which no page can mute — and ends a session
// after ~5 s of silence, so the old always-on "Oi Casa" beeped every ~6 s and
// tap-to-talk beeped too. Here nothing of Chrome's is used:
//  - the page opens the mic itself (getUserMedia makes no sound);
//  - "Oi Casa" is spotted ON THE DEVICE by Vosk (WASM, the small pt-BR model,
//    grammar = just the call) — no audio leaves the tablet while it waits;
//  - the request is STREAMED to Azure speech-to-text while it's spoken (Speech
//    SDK, a 10-min token from /api/suggest-ping?action=stt-token), only after
//    the call or a tap: the text is ready ~0.3 s after the last word. If that
//    fails, the recording is uploaded whole to ?action=listen instead.
// Same public shape as RoofEars, so Roof.tsx drives either.
// Measured on a TCL 8492A (2026-12-18): 5/5 calls heard (near, ~3 m, with
// music), no false trigger over ~40 min of a meeting with confidence ≥ 0.7 and
// "oi casa" as the only phrase; ~1 core of 4 while people talk, ~nothing in a
// quiet room (only voiced audio reaches the decoder).

import { supabase } from '../lib/supabase'
import { API_BASE } from './util'
import { afterWake, heardCasaCall, isJustCall, meaningfulRequest, type EarsHandlers, type EarsState } from './wake'

const VOSK_JS = '/vosk/vosk-0.0.8.js'
/** One model per language that has a wake phrase on Android. pt only so far:
 *  en / es on Android are tap-only (still beep-free). */
const MODELS: Record<string, { url: string; grammar: string[]; call: RegExp }> = {
  // Look-alikes in the grammar on purpose: with "oi casa" as the only phrase
  // every "oi …" was forced into it ("Oi Roof" opened Roof, 2026-12-18). With
  // them, on the tablet: "Oi Roof" → "oi rua", "Oi Rosa" → "oi rosa", "Oi
  // Casa" → "oi casa" at confidence 1.00.
  pt: {
    url: '/vosk/pt-0.3.tar.gz',
    grammar: ['oi casa', 'oi rosa', 'oi rua', 'oi roupa', 'oi gente', 'ei', 'oi', 'casa', '[unk]'],
    call: /\boi casa\b/,
  },
}
const MIN_CONF = 0.7 // per word of the call; below it the 3 false triggers of the meeting test
const CHUNK = 2048
const PREROLL_MS = 900 // audio kept from before the voice started
const END_SILENCE_MS = 1100 // a pause this long ends a request
const WAIT_MS = 7000 // no word at all this long after the call / tap → nothing
const MAX_MS = 14000 // a request never runs longer (the server takes 15 s)
const DEAF_AFTER_WAKE_MS = 750 // Roof's start chime must not count as the request starting
const HANGOVER_MS = 1000 // a stretch of voice ends after this much quiet
// The decoder runs at ~0.7x real time on the tablet with Modo Casa up, so a
// room in conversation piled up a 5–6 s backlog and "Oi Casa" opened Roof that
// late (measured 2026-12-18). The call opens a phrase, so only a phrase's
// first CALL_WINDOW_MS is decoded, a pause of PHRASE_GAP_MS starts a new
// phrase, and the queue in the worker never passes MAX_BACKLOG chunks.
const CALL_WINDOW_MS = 2000
const PHRASE_GAP_MS = 900 // "Oi, Casa" has a breath in it: 450 split it into two phrases
const MAX_BACKLOG = 10 // chunks of 128 ms, counted AFTER the phrase's pre-roll
const DECODE_PREROLL = 3 // chunks of the pre-roll the decoder gets (~0.4 s)

/* Minimal typing for vosk-browser (loaded as a script, window.Vosk). */
interface VoskWord {
  word: string
  conf: number
}
interface VoskRecognizer {
  on(ev: 'result' | 'partialresult', cb: (m: { result: { text?: string; partial?: string; result?: VoskWord[] } }) => void): void
  setWords(on: boolean): void
  acceptWaveformFloat(buf: Float32Array, rate: number): void
  retrieveFinalResult(): void
  remove(): void
}
interface VoskModel {
  KaldiRecognizer: new (rate: number, grammar?: string) => VoskRecognizer
  terminate(): void
}
type VoskLib = { createModel(url: string, logLevel?: number): Promise<VoskModel> }

let voskLib: Promise<VoskLib> | null = null
function loadVosk(): Promise<VoskLib> {
  if (!voskLib) {
    voskLib = new Promise<VoskLib>((resolve, reject) => {
      const w = window as unknown as { Vosk?: VoskLib }
      if (w.Vosk) return resolve(w.Vosk)
      const s = document.createElement('script')
      s.src = VOSK_JS
      s.async = true
      s.onload = () => (w.Vosk ? resolve(w.Vosk) : reject(new Error('vosk')))
      s.onerror = () => reject(new Error('vosk'))
      document.head.appendChild(s)
    }).catch((e) => {
      voskLib = null
      throw e
    })
  }
  return voskLib
}

/** Is this the device where Roof's ears are local (no Chrome recogniser)? */
export const localEarsWanted = (): boolean => {
  if (typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent) || !navigator.mediaDevices?.getUserMedia) return false
  // On for every Android device since 2026-12-18 (owner approved after a week
  // on his tablet). `casa.localEars=0` on a device = Chrome's recogniser again
  // (escape hatch for support; no UI).
  try {
    return localStorage.getItem('casa.localEars') !== '0'
  } catch {
    return true
  }
}
/** Can "Oi Casa" be spotted here in `lang`? */
export const localWakeLang = (lang: string): boolean => !!MODELS[lang]

// ── audio helpers ────────────────────────────────────────────────────────────

function to16k(chunks: Float32Array[], rate: number): Int16Array {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const all = new Float32Array(total)
  let o = 0
  for (const c of chunks) {
    all.set(c, o)
    o += c.length
  }
  const ratio = rate / 16000
  const n = Math.floor(total / ratio)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    const v = all[Math.min(total - 1, Math.round(i * ratio))]
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
  }
  return out
}

function wavBase64(pcm: Int16Array): string {
  const buf = new ArrayBuffer(44 + pcm.length * 2)
  const v = new DataView(buf)
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // mono
  v.setUint32(24, 16000, true)
  v.setUint32(28, 32000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, pcm.length * 2, true)
  new Int16Array(buf, 44).set(pcm)
  const bytes = new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** The recorded request → text ('' on any failure: Roof then just closes). */
async function transcribe(chunks: Float32Array[], rate: number, lang: string): Promise<string> {
  try {
    const { data } = await supabase.auth.getSession()
    const token = data.session?.access_token
    if (!token) return ''
    const res = await fetch(`${API_BASE}/api/suggest-ping?action=listen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ audio: wavBase64(to16k(chunks, rate)), lang }),
    })
    if (!res.ok) return ''
    const j = (await res.json().catch(() => null)) as { text?: string } | null
    return typeof j?.text === 'string' ? j.text : ''
  } catch {
    return ''
  }
}

// ── live transcription ───────────────────────────────────────────────────────

type SpeechSdk = typeof import('microsoft-cognitiveservices-speech-sdk')
let sdkLoad: Promise<SpeechSdk> | null = null
const loadSdk = (): Promise<SpeechSdk> =>
  (sdkLoad ??= import('microsoft-cognitiveservices-speech-sdk').catch((e) => {
    sdkLoad = null
    throw e
  }))

// A token lives 10 min: one is kept ready (fetched while the mic waits for
// the call, reused for 8 min), so a request doesn't wait ~1 s for it before
// its audio can flow (measured on the tablet, 2026-12-18).
let tokenCache: { at: number; tok: Promise<{ token: string; region: string } | null> } | null = null
const TOKEN_REUSE_MS = 8 * 60 * 1000
function sttToken(): Promise<{ token: string; region: string } | null> {
  if (tokenCache && Date.now() - tokenCache.at < TOKEN_REUSE_MS) return tokenCache.tok
  const tok = fetchSttToken().then((t) => {
    // No token (not Plus, offline): ask again in a minute, not per phrase.
    if (!t) tokenCache = { at: Date.now() - TOKEN_REUSE_MS + 60_000, tok: Promise.resolve(null) }
    return t
  })
  tokenCache = { at: Date.now(), tok }
  return tok
}
type Sdk = SpeechSdk
type Wired = {
  push: import('microsoft-cognitiveservices-speech-sdk').PushAudioInputStream
  rec: import('microsoft-cognitiveservices-speech-sdk').SpeechRecognizer
}
function buildRecognizer(sdk: Sdk, tok: { token: string; region: string }, lang: string): Wired {
  const cfg = sdk.SpeechConfig.fromAuthorizationToken(tok.token, tok.region)
  cfg.speechRecognitionLanguage = STT_LOCALE[lang] ?? 'pt-BR'
  cfg.setProfanity(sdk.ProfanityOption.Raw)
  cfg.setProperty(sdk.PropertyId.Speech_SegmentationSilenceTimeoutMs, String(SEGMENT_SILENCE_MS))
  const push = sdk.AudioInputStream.createPushStream(sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1))
  return { push, rec: new sdk.SpeechRecognizer(cfg, sdk.AudioConfig.fromStreamInput(push)) }
}

// The connection to Azure, opened BEFORE the call is confirmed (on any "oi…"
// the detector hears). Opening it after Roof opened put the live text ~1.7 s
// behind the voice for the whole request — Azure works at the pace of speech,
// so a late start is never caught up (measured on the tablet, 2026-12-18).
// No audio flows until a request starts, so a standby costs nothing.
let standby: (Wired & { lang: string; at: number }) | null = null
const STANDBY_MS = 60 * 1000
function dropStandby() {
  const sb = standby
  standby = null
  if (sb) {
    try {
      sb.rec.close()
      sb.push.close()
    } catch {
      /* closed */
    }
  }
}
async function preconnect(lang: string): Promise<void> {
  if (standby && standby.lang === lang && Date.now() - standby.at < STANDBY_MS) return
  try {
    const [sdk, tok] = await Promise.all([loadSdk(), sttToken()])
    if (!tok || (standby && standby.lang === lang && Date.now() - standby.at < STANDBY_MS)) return
    dropStandby()
    const w = buildRecognizer(sdk, tok, lang)
    sdk.Connection.fromRecognizer(w.rec).openConnection()
    standby = { ...w, lang, at: Date.now() }
  } catch {
    /* the request will connect itself */
  }
}
function takeStandby(lang: string): Wired | null {
  const sb = standby
  if (!sb || sb.lang !== lang || Date.now() - sb.at > STANDBY_MS) return null
  standby = null
  return { push: sb.push, rec: sb.rec }
}

/** Waiting for the call: have the SDK loaded, a token in hand and, when
 *  `lang` is given (an "oi…" was heard), a connection open. */
function readyStt(lang?: string): void {
  if (lang) void preconnect(lang)
  else {
    void loadSdk().catch(() => {})
    void sttToken()
  }
}

async function fetchSttToken(): Promise<{ token: string; region: string } | null> {
  try {
    const { data } = await supabase.auth.getSession()
    const jwt = data.session?.access_token
    if (!jwt) return null
    const res = await fetch(`${API_BASE}/api/suggest-ping?action=stt-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}` },
    })
    if (!res.ok) return null
    const j = (await res.json().catch(() => null)) as { token?: string; region?: string } | null
    return j?.token && j.region ? { token: j.token, region: j.region } : null
  } catch {
    return null
  }
}

const STT_LOCALE: Record<string, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-MX' }
const SEGMENT_SILENCE_MS = 800 // Azure closes a phrase after this much quiet

/** A small ring of what the ears did, for debugging on the tablet over CDP
 *  (`window.__roofLog`). Text only, never audio; kept on the device. */
const dbg = (...a: unknown[]) => {
  const w = window as unknown as { __roofLog?: unknown[][] }
  const log = (w.__roofLog ??= [])
  log.push([Math.round(performance.now()), ...a])
  if (log.length > 300) log.shift()
}

/** The text so far is a request (not just "Oi Casa" or a filler)? */
const requestIn = (text: string): string => {
  const r = afterWake(text) ?? meaningfulRequest(text)
  // "Oi Casa. Oi Casa." (called twice) is still no request.
  return isJustCall(r) ? '' : r
}

/** One request streamed to Azure while it's spoken. Audio written before the
 *  connection is up is queued (the SDK buffers it too), so nothing is lost to
 *  the token fetch. `onText` fires once, with everything heard, as soon as a
 *  closed phrase holds a request; "Oi Casa" alone followed by a pause doesn't
 *  count — listening goes on for what comes next. */
class LiveStt {
  private push: import('microsoft-cognitiveservices-speech-sdk').PushAudioInputStream | null = null
  private rec: import('microsoft-cognitiveservices-speech-sdk').SpeechRecognizer | null = null
  private queue: ArrayBuffer[] = []
  private segments: string[] = []
  private ended = false
  private done = false
  private failed = false
  private settle: ((t: string | null) => void) | null = null
  readonly result: Promise<string | null>

  private onText: (text: string) => void
  private onPartial: (text: string) => void
  private onNoCall: (() => void) | null
  private callSeen: boolean

  /** `onNoCall` set = opened by the spoken call: Azure's first phrase must
   *  hold "Oi Casa" too, else it wasn't one and `onNoCall` fires instead. */
  constructor(lang: string, onText: (text: string) => void, onPartial: (text: string) => void, onNoCall: (() => void) | null = null) {
    this.onText = onText
    this.onPartial = onPartial
    this.onNoCall = onNoCall
    this.callSeen = !onNoCall
    this.result = new Promise((resolve) => (this.settle = resolve))
    void this.start(lang)
  }

  private heard(): string {
    return this.segments.join(' ').trim()
  }

  private finishWith(t: string | null) {
    if (this.done) return
    this.done = true
    this.settle?.(t)
    this.close()
  }

  private async start(lang: string) {
    try {
      const ready = takeStandby(lang)
      dbg('stt start', ready ? 'standby' : 'fresh')
      const sdk = await loadSdk()
      let wired = ready
      if (!wired) {
        const tok = await sttToken()
        if (this.done) return
        if (!tok) return this.fail()
        wired = buildRecognizer(sdk, tok, lang)
      }
      if (this.done) {
        wired.rec.close()
        return
      }
      const { push, rec } = wired
      this.push = push
      this.rec = rec
      rec.recognizing = (_s, e) => {
        dbg('stt partial', e.result.text)
        if (!this.done) this.onPartial(`${this.heard()} ${e.result.text ?? ''}`.trim())
      }
      rec.recognized = (_s, e) => {
        dbg('stt final', e.result.reason, e.result.text)
        if (this.done || e.result.reason !== sdk.ResultReason.RecognizedSpeech || !e.result.text) return
        this.segments.push(e.result.text)
        const all = this.heard()
        if (!this.callSeen) {
          // Azure may close "Oi," as a phrase of its own: wait for the next.
          if (!heardCasaCall(all) && isJustCall(all)) return
          if (!heardCasaCall(all)) {
            dbg('stt no call', all)
            this.onNoCall?.()
            this.finishWith(null)
            return
          }
          this.callSeen = true
        }
        if (requestIn(all)) {
          this.onText(all)
          this.finishWith(all)
        }
      }
      rec.canceled = (_s, e) => {
        dbg('stt canceled', e.reason, e.errorDetails)
        if (e.reason === sdk.CancellationReason.Error) {
          console.warn('[roof] live stt', e.errorCode, e.errorDetails)
          if (!this.segments.length) return this.fail()
        }
        this.finishWith(this.heard())
      }
      rec.sessionStopped = () => {
        dbg('stt stopped')
        this.finishWith(this.heard())
      }
      for (const b of this.queue) push.write(b)
      this.queue = []
      if (this.ended) push.close()
      rec.startContinuousRecognitionAsync(undefined, () => this.fail())
    } catch (e) {
      console.warn('[roof] live stt', e)
      this.fail()
    }
  }

  private fail() {
    this.failed = true
    this.finishWith(null)
  }

  get broken() {
    return this.failed
  }

  write(chunk: Float32Array, rate: number) {
    if (this.done || this.ended) return
    const b = to16k([chunk], rate).buffer as ArrayBuffer
    if (this.push) this.push.write(b)
    else this.queue.push(b)
  }

  /** No more audio: Azure closes the last phrase. Resolves with everything
   *  heard ('' = nothing), or null if streaming never worked. */
  end(): Promise<string | null> {
    if (!this.ended) {
      this.ended = true
      this.push?.close()
      setTimeout(() => this.finishWith(this.push ? this.heard() : null), 2500)
    }
    return this.result
  }

  cancel() {
    this.finishWith(null)
  }

  private close() {
    const rec = this.rec
    this.rec = null
    try {
      this.push?.close()
    } catch {
      /* closed */
    }
    if (rec) rec.stopContinuousRecognitionAsync(() => rec.close(), () => rec.close())
  }
}

// ── the ears ─────────────────────────────────────────────────────────────────

export class LocalEars {
  private lang: string
  private h: EarsHandlers
  private mode: 'wake' | 'capture' | 'paused' = 'paused'
  private wakeArmed = false
  private denied = false
  private broken = false
  private disposed = false
  // mic
  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private opening: Promise<void> | null = null
  private rate = 16000
  // voice activity
  private floor = 0.003
  private ring: Float32Array[] = []
  private utt: Float32Array[] = [] // the current stretch of voice (+ pre-roll)
  private inUtt = false
  private lastVoiceAt = 0
  // wake word
  private model: VoskModel | null = null
  private modelLang = ''
  private rec: VoskRecognizer | null = null
  private loading = false
  private hearingOff: ReturnType<typeof setTimeout> | null = null
  private forced = false
  private dec: 'idle' | 'feeding' | 'skipping' = 'idle'
  private decStart = 0
  private decBase = 0 // backlog already queued when the phrase started
  private sent = 0 // chunks handed to the decoder…
  private got = 0 // …and answered (one message per chunk)
  private pending = false // opened on the partial, the final not in yet
  private confirmed: ((ok: boolean) => void) | null = null
  // capture
  private cap: Float32Array[] | null = null
  private live: LiveStt | null = null
  private capByCall = false
  // The last ~10 s of audio, timed, and where each decoded phrase started:
  // the recording that goes to Azure starts at the phrase that HELD the call.
  // It used to start at the latest stretch of voice, which — the detector
  // running ~1 s behind — was often the question already, so Azure never
  // heard "Oi Casa" and the call check closed Roof (owner, 2026-12-18).
  private hist: { t: number; c: Float32Array }[] = []
  private phrases: { n: number; t: number }[] = []
  private capStart = 0
  private capVoice = false
  private capLastVoice = 0
  private capLastTalk = 0 // loud audio, which may be just Roof's own chime
  private deafUntil = 0
  private gen = 0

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
    this.ensure()
  }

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
    this.gen++
    this.pending = false
    this.mode = 'capture'
    this.startCapture([], 300)
    this.ensure()
    this.emitState()
  }

  release() {
    this.gen++
    this.pending = false
    this.dropCapture()
    this.mode = this.wakeArmed ? 'wake' : 'paused'
    this.ensure()
    this.emitState()
  }

  pause() {
    this.gen++
    this.pending = false
    this.dropCapture()
    this.mode = 'paused'
    this.ensure()
    this.emitState()
  }

  wakeUp() {
    if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => {})
    this.ensure()
  }

  dispose() {
    this.disposed = true
    this.gen++
    this.dropCapture()
    this.closeMic()
    try {
      this.rec?.remove()
      this.model?.terminate()
    } catch {
      /* gone */
    }
    this.rec = null
    this.model = null
    if (this.hearingOff) clearTimeout(this.hearingOff)
  }

  get state(): EarsState {
    if (this.broken) return 'unsupported'
    if (this.denied) return 'denied'
    if (this.mode === 'capture') return 'capturing'
    if (this.mode === 'wake' && this.wakeReady()) return this.hearingOff ? 'hearing' : 'waiting'
    return 'off'
  }

  private wakeReady() {
    return !!this.stream && !!this.rec && this.modelLang === this.lang
  }

  private emitState() {
    if (!this.disposed) this.h.onState(this.state)
  }

  /** Mic on while listening for the call or capturing; off otherwise. */
  private ensure() {
    if (this.disposed || this.broken) return
    const wake = this.wakeArmed && localWakeLang(this.lang)
    // Paused with the call armed (Roof talking) keeps the mic: no re-open per turn.
    const need = this.mode === 'capture' || wake
    if (wake) void this.loadModel()
    if (need && !this.denied) void this.openMic()
    else if (!need) this.closeMic()
  }

  private async loadModel() {
    if (this.loading || (this.model && this.modelLang === this.lang)) return
    const spec = MODELS[this.lang]
    if (!spec) return
    this.loading = true
    const lang = this.lang
    try {
      const Vosk = await loadVosk()
      // Absolute: the decoder runs in a blob: worker. Versioned file names, so
      // sw.js's cache-first keeps them (no 32 MB download per visit).
      const model = await Vosk.createModel(new URL(spec.url, location.origin).href)
      if (this.disposed) return model.terminate()
      try {
        this.rec?.remove()
        this.model?.terminate()
      } catch {
        /* old one */
      }
      this.model = model
      this.modelLang = lang
      this.rec = null
      this.makeRecognizer()
    } catch {
      // No model (offline on the first visit…): the call just isn't offered
      // until the next wakeUp; tap-to-talk is unaffected.
    } finally {
      this.loading = false
      this.emitState()
    }
  }

  private makeRecognizer() {
    if (!this.model || !this.ctx) return
    const spec = MODELS[this.modelLang]
    const rec = new this.model.KaldiRecognizer(this.rate, JSON.stringify(spec.grammar))
    rec.setWords(true)
    this.sent = 0
    this.got = 0
    rec.on('partialresult', (m) => {
      this.got++
      const partial = m.result.partial ?? ''
      if (partial) dbg('vosk partial', partial, this.sent - this.got)
      if (this.mode !== 'wake' || this.cap || !/\boi\b/.test(partial)) return
      readyStt(this.lang) // an "oi…": maybe the call — connect to Azure now
      // The call is already in the partial (~0.7–1 s after it was said; the
      // final, with its confidence, comes ~1–2 s later on the tablet). Open
      // Roof NOW, silently, and ask the decoder for the final; the chime
      // plays when it confirms, and a low-confidence one closes Roof quietly.
      if (spec.call.test(partial) && !this.forced) {
        this.forced = true
        this.finalize(rec)
        this.beginWake(true)
        return
      }
      if (this.hearingOff) clearTimeout(this.hearingOff)
      this.hearingOff = setTimeout(() => {
        this.hearingOff = null
        this.emitState()
      }, 1600)
      this.emitState()
    })
    rec.on('result', (m) => {
      this.got++
      dbg('vosk final', m.result.text, (m.result.result ?? []).map((w) => `${w.word}:${w.conf.toFixed(2)}`).join(' '))
      this.onFinal(m.result.text ?? '', m.result.result ?? [])
    })
    this.rec = rec
    this.emitState()
  }

  /** The call (maybe not yet confirmed): Roof opens and the recording starts
   *  with the stretch that held it — Azure reads "Oi Casa, o que tem na lista"
   *  and afterWake() keeps what follows. */
  /** Audio from the start of the phrase the decoder was on when it heard the
   *  call (it answers in order: the phrase whose first chunk it has reached). */
  private callAudio(): Float32Array[] {
    let from = -1
    for (const p of this.phrases) if (p.n < this.got) from = p.t
    const seed = from < 0 ? [] : this.hist.filter((h) => h.t >= from).map((h) => h.c)
    return seed.length ? seed : this.utt.slice()
  }

  private beginWake(quiet: boolean) {
    if (this.hearingOff) clearTimeout(this.hearingOff)
    this.hearingOff = null
    this.gen++
    this.mode = 'capture'
    this.pending = quiet
    // The request starts counting only with voice AFTER the call: counting
    // the call itself as "already talking" closed Roof 1 s after a bare "Oi
    // Casa". A request said in the same breath is in the seed and reaches
    // Azure anyway, which ends the capture as soon as it holds a request.
    const seed = this.callAudio()
    dbg('wake', quiet ? 'partial' : 'final', `seed ${Math.round((seed.length * CHUNK * 1000) / this.rate)}ms`)
    this.startCapture(seed, DEAF_AFTER_WAKE_MS, false, true)
    this.h.onWake(quiet)
    this.emitState()
  }

  private callHeard(text: string, words: VoskWord[]): boolean {
    const spec = MODELS[this.modelLang]
    if (!spec || !spec.call.test(text)) return false
    const i = words.findIndex((w, k) => w.word === 'oi' && words[k + 1]?.word === 'casa')
    return i >= 0 && words[i].conf >= MIN_CONF && words[i + 1].conf >= MIN_CONF
  }

  private onFinal(text: string, words: VoskWord[]) {
    this.forced = false
    const ok = this.callHeard(text, words)
    if (this.pending) {
      this.pending = false
      this.confirmed?.(ok)
      if (ok) this.h.onWakeConfirmed?.()
      else if (this.mode === 'capture') {
        // Not the call after all: drop the recording, back to waiting, quietly.
        this.gen++
        this.dropCapture()
        this.mode = this.wakeArmed ? 'wake' : 'paused'
        this.h.onWakeCancelled?.()
        this.emitState()
      }
      return
    }
    // A call closed by the pause after it (no partial caught it first).
    if (ok && this.mode === 'wake' && !this.cap) this.beginWake(false)
  }

  private dropCapture() {
    this.cap = null
    this.live?.cancel()
    this.live = null
  }

  private startCapture(seed: Float32Array[], deafMs: number, alreadySaid = false, byCall = false) {
    const now = performance.now()
    this.capByCall = byCall
    this.live?.cancel()
    const my = this.gen
    const live = new LiveStt(
      this.lang,
      (text) => {
        if (my === this.gen && this.cap && this.live === live) void this.finish(true, text)
      },
      (text) => {
        if (my !== this.gen || this.live !== live) return
        // "oi", "oi cas": the call itself, still coming in — showing it read
        // as Roof mishearing (the tablet video, 2026-12-18).
        const req = requestIn(text)
        if (!req || isJustCall(req) || isJustCall(text)) return
        this.h.onHeard(req)
        // Words past the call: the request has started (see onAudio).
        this.capVoice = true
        this.capLastVoice = performance.now()
      },
      byCall
        ? () => {
            // Azure didn't hear "Oi Casa": not a call — close, quietly.
            if (my !== this.gen || this.live !== live) return
            this.gen++
            this.pending = false
            this.dropCapture()
            this.mode = this.wakeArmed ? 'wake' : 'paused'
            this.h.onWakeCancelled?.()
            this.ensure()
            this.emitState()
          }
        : null,
    )
    for (const c of seed) live.write(c, this.rate)
    this.live = live
    this.cap = seed
    this.capStart = now
    this.capVoice = alreadySaid
    this.capLastVoice = alreadySaid ? this.lastVoiceAt : 0
    this.capLastTalk = this.capLastVoice
    this.deafUntil = now + deafMs
  }

  private async openMic() {
    if (this.stream || this.opening) return this.opening ?? undefined
    this.opening = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        })
        if (this.disposed) return stream.getTracks().forEach((t) => t.stop())
        const ctx = new AudioContext({ sampleRate: 16000 })
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {})
          // Chrome may hold a context until a touch: the kiosk gets one soon.
          const go = () => {
            void ctx.resume().catch(() => {})
            window.removeEventListener('pointerdown', go)
          }
          window.addEventListener('pointerdown', go)
        }
        const src = ctx.createMediaStreamSource(stream)
        const proc = ctx.createScriptProcessor(CHUNK, 1, 1)
        proc.onaudioprocess = (e) => this.onAudio(new Float32Array(e.inputBuffer.getChannelData(0)))
        src.connect(proc)
        proc.connect(ctx.destination)
        this.stream = stream
        this.ctx = ctx
        this.proc = proc
        this.rate = ctx.sampleRate
        this.denied = false
        if (this.model && !this.rec) this.makeRecognizer()
        readyStt()
      } catch (e) {
        const name = (e as { name?: string })?.name
        if (name === 'NotAllowedError' || name === 'SecurityError') this.denied = true
        else if (name === 'NotFoundError' || name === 'NotSupportedError') this.broken = true
      } finally {
        this.opening = null
        this.emitState()
      }
    })()
    return this.opening
  }

  private closeMic() {
    if (!this.stream) return
    try {
      this.proc?.disconnect()
      this.stream.getTracks().forEach((t) => t.stop())
      void this.ctx?.close()
    } catch {
      /* closed */
    }
    this.stream = null
    this.ctx = null
    this.proc = null
    this.ring = []
    this.utt = []
    this.inUtt = false
    // A recogniser is tied to the context's rate; a new one comes with the mic.
    try {
      this.rec?.remove()
    } catch {
      /* gone */
    }
    this.rec = null
    this.emitState()
  }

  /** Waiting for the call: the start of each phrase goes to the decoder. */
  private decode(data: Float32Array, voiced: boolean, now: number) {
    const rec = this.rec
    if (this.mode !== 'wake' || this.cap || !rec) {
      this.dec = 'idle'
      return
    }
    const quiet = now - this.lastVoiceAt > PHRASE_GAP_MS
    if (this.dec === 'idle') {
      if (!voiced) return
      // Still behind from earlier phrases (talk or TV between two calls left
      // the second "Oi Casa" ~10 s late, 2026-12-18): skip this phrase and let
      // the queue drain, so the delay never builds past ~1 s. (Removing the
      // recognizer does NOT drop its queued audio — tried: 24 s.)
      if (this.sent - this.got > MAX_BACKLOG) {
        dbg('skip phrase', this.sent - this.got)
        this.dec = 'skipping'
        return
      }
      this.dec = 'feeding'
      // Maybe the call: connect to Azure now (one token / socket a minute at
      // most) — waiting for the decoder's "oi" left it ~1.7 s late.
      readyStt(this.lang)
      this.decStart = now
      // A little pre-roll too, so a call's first syllable isn't lost. The
      // backlog is measured from here: counting the pre-roll in it cut EVERY
      // phrase off at its first chunk (2026-12-18, "Oi Casa" went deaf).
      this.decBase = this.sent - this.got
      const pre = this.ring.slice(-DECODE_PREROLL)
      const chunkMs = (data.length / this.rate) * 1000
      this.phrases.push({ n: this.sent, t: now - (pre.length + 0.5) * chunkMs })
      if (this.phrases.length > 12) this.phrases.shift()
      for (const c of pre) this.feed(rec, c)
      this.decBase += Math.min(DECODE_PREROLL, this.ring.length)
    }
    if (this.dec === 'feeding') {
      const backlog = this.sent - this.got - Math.max(0, this.decBase)
      const over = now - this.decStart > CALL_WINDOW_MS || backlog > MAX_BACKLOG
      if (quiet || over) {
        // The decoder only hears phrase starts, so it never gets the trailing
        // silence it needs to close one by itself: close it here (without
        // this "oi casa" stayed a partial forever).
        if (!this.forced) this.finalize(rec)
        this.dec = quiet ? 'idle' : 'skipping'
        return
      }
      this.feed(rec, data)
      return
    }
    // skipping the rest of a long phrase
    if (quiet) this.dec = 'idle'
  }

  /** Ask for the phrase's final (answered with one 'result' message). */
  private finalize(rec: VoskRecognizer) {
    this.sent++
    rec.retrieveFinalResult()
  }

  private feed(rec: VoskRecognizer, chunk: Float32Array) {
    this.sent++
    rec.acceptWaveformFloat(chunk, this.rate)
  }

  private onAudio(data: Float32Array) {
    if (document.visibilityState === 'hidden') return
    const now = performance.now()
    let sum = 0
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i]
    const rms = Math.sqrt(sum / data.length)
    // The room's own level: follows quiet at once, noise (a fan, the TV) slowly.
    this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.995 + rms * 0.005
    this.floor = Math.max(this.floor, 0.0005)
    const voiced = rms > Math.max(this.floor * 3, 0.006)
    // Talking, for "has the request ended?": a firmer bar, so room noise
    // doesn't keep a request open (it ran to 8–10 s on the first try).
    const talking = rms > Math.max(this.floor * 4, 0.01)

    // The current stretch of voice, with a little audio from before it.
    const chunkMs = (data.length / this.rate) * 1000
    if (voiced) {
      this.lastVoiceAt = now
      if (!this.inUtt) {
        this.inUtt = true
        this.utt = this.ring.slice()
      }
    }
    this.hist.push({ t: now, c: data })
    while (this.hist.length && now - this.hist[0].t > 10000) this.hist.shift()
    this.decode(data, voiced, now)
    this.ring.push(data)
    if (this.ring.length * chunkMs > PREROLL_MS) this.ring.shift()
    const live = this.inUtt && now - this.lastVoiceAt < HANGOVER_MS
    if (this.inUtt) {
      this.utt.push(data)
      if (this.utt.length * chunkMs > MAX_MS) this.utt.shift()
      if (!live) this.inUtt = false
    }

    // Recording a request.
    if (this.cap) {
      this.cap.push(data)
      this.live?.write(data, this.rate)
      if (talking && now >= this.deafUntil) this.capLastTalk = now
      // While Azure streams, the request starts only when it hears WORDS
      // beyond the call (its partials set capVoice): loudness alone counted
      // Roof's own chime and the room as "talking", so a bare "Oi Casa" ended
      // 1 s later and closed (the tablet video, 2026-12-18). Without Azure,
      // loudness is all there is.
      const streaming = !!this.live && !this.live.broken
      if (this.capLastTalk && (!streaming || this.capVoice)) {
        this.capVoice = true
        this.capLastVoice = Math.max(this.capLastVoice, this.capLastTalk)
      }
      const ended = this.capVoice && now - this.capLastVoice > END_SILENCE_MS
      const nothing = !this.capVoice && now - this.capStart > WAIT_MS
      const tooLong = now - this.capStart > MAX_MS
      if (ended || nothing || tooLong) {
        dbg('capture end', ended ? 'pause' : nothing ? 'nothing' : 'too long')
        void this.finish(!nothing)
      }
    }
  }

  private async finish(said: boolean, heard?: string) {
    const chunks = this.cap ?? []
    const byCall = this.capByCall
    const live = this.live
    this.live = null
    const my = ++this.gen
    this.cap = null
    this.mode = 'paused'
    this.emitState()
    if (!said) {
      live?.cancel()
      this.h.onDone('')
      return
    }
    // Stop streaming now: Azure closes the last phrase while we wait below.
    const streamed = heard !== undefined ? Promise.resolve(heard) : live ? live.end() : Promise.resolve(null)
    this.h.onHeard('…')
    // Recorded before the decoder confirmed the call: wait for it (≤ 3 s).
    if (this.pending) {
      const ok = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 3000)
        this.confirmed = (v) => {
          clearTimeout(t)
          resolve(v)
        }
      })
      this.confirmed = null
      this.pending = false
      if (my !== this.gen || this.disposed) return
      if (!ok) {
        live?.cancel()
        this.h.onWakeCancelled?.()
        return
      }
    }
    // Live text when streaming worked; else the whole recording, uploaded.
    const live1 = await streamed
    if (my !== this.gen || this.disposed) return
    const text = live1 ?? (await transcribe(chunks, this.rate, this.lang))
    if (my !== this.gen || this.disposed) return
    // After a call the text starts with it ("Oi Casa, o que…"); a tap's may too.
    // Opened by the spoken call: the transcript must hold "Oi Casa" as well.
    if (byCall && !heardCasaCall(text)) {
      this.h.onDone('')
      return
    }
    this.h.onDone(requestIn(text))
  }
}
