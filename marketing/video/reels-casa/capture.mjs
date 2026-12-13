// Records the REAL Modo Casa hub (local dev server, seeded dev household) as a
// screencast: iPad Air 11" landscape (1180×820 pt), light theme, pt-BR, and the
// clock set to a weekday morning so the agenda has the household's real event.
//   node reels-casa/capture.mjs   (dev server on :5173 first)
// Writes reels-casa/cap/NNNNN.jpg + times.txt (seconds since start per frame).
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const WebSocket = require(path.resolve(here, '../../../mobile/node_modules/ws'))

const W = 1180, H = 820, DSF = 1.5, PORT = 9850
const CLOCK = process.env.CLOCK || '2026-12-14T08:24:00'
const profile = path.join(here, '.chrome-profile')
const out = path.join(here, 'cap')
fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true })
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--hide-scrollbars', `--window-size=${W},${H}`,
  `--user-data-dir=${profile}`, '--lang=pt-BR', 'about:blank',
], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let wsUrl
for (let i = 0; i < 60 && !wsUrl; i++) {
  try { wsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((x) => x.type === 'page')?.webSocketDebuggerUrl } catch {}
  if (!wsUrl) await sleep(200)
}
const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 })
await new Promise((r) => ws.on('open', r))
let id = 0, n = 0, t0 = 0
const pending = new Map(), times = []
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
ws.on('message', (m) => {
  const d = JSON.parse(m)
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) }
  if (d.method === 'Page.screencastFrame') {
    const p = d.params
    if (!t0) t0 = p.metadata.timestamp
    fs.writeFileSync(path.join(out, String(++n).padStart(5, '0') + '.jpg'), Buffer.from(p.data, 'base64'))
    times.push((p.metadata.timestamp - t0).toFixed(3))
    send('Page.screencastFrameAck', { sessionId: p.sessionId })
  }
})
const js = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.result?.value
// Center of the first element whose text starts with `txt` (smallest match).
const tap = async (txt, sel = 'button,[role=button],h2,h3,div,span') => {
  const c = await js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => (e.innerText||e.getAttribute('aria-label')||'').trim().startsWith(${JSON.stringify(txt)}) && e.offsetParent);
    els.sort((a,b) => a.innerText.length - b.innerText.length); const e = els[0]; if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2] })()`)
  if (!c) { console.log('NOT FOUND', txt); return }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: c[0], y: c[1], button: 'left', clickCount: 1 })
}

await send('Page.enable'); await send('Runtime.enable')
// The dev server has no /api: forward the page's /api calls to production (same Supabase).
await send('Fetch.enable', { patterns: [{ urlPattern: '*localhost:5173/api/*' }] })
ws.on('message', async (m) => {
  const d = JSON.parse(m)
  if (d.method !== 'Fetch.requestPaused') return
  const r = d.params.request
  try {
    const url = r.url.replace('http://localhost:5173', 'https://one-roof-app.vercel.app')
    const res = await fetch(url, { method: r.method, headers: r.headers, body: r.postData })
    const body = Buffer.from(await res.arrayBuffer()).toString('base64')
    const headers = [...res.headers].filter(([k]) => !['content-encoding', 'content-length'].includes(k)).map(([name, value]) => ({ name, value }))
    console.log('API', r.method, url.split('?')[0], res.status)
    send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: res.status, responseHeaders: headers, body })
  } catch (e) { console.log('API fail', e.message); send('Fetch.failRequest', { requestId: d.params.requestId, errorReason: 'Failed' }) }
})
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DSF, mobile: false })
await send('Emulation.setLocaleOverride', { locale: 'pt-BR' })
await send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' })
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
  const RealDate = Date, shift = new RealDate(${JSON.stringify(CLOCK)}).getTime() - RealDate.now();
  class D extends RealDate { constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift) } static now() { return RealDate.now() + shift } }
  globalThis.Date = D; localStorage.setItem('casa.prefs', JSON.stringify({ theme: 'light', layout: 'panel', frameIdle: 0 }))
})()` })
await send('Page.navigate', { url: 'http://localhost:5173/casa' })
await sleep(4000)
if (await js(`!!document.body.innerText.match(/dev account|conta de dev|conta dev/i)`)) {
  const btn = await js(`[...document.querySelectorAll('button')].map(b=>b.innerText).find(s=>/dev/i.test(s))`)
  await tap(btn, 'button'); await sleep(5000)
}
await send('Page.reload'); await sleep(6000)

const capStart = Date.now()
await send('Page.startScreencast', { format: 'jpeg', quality: 90, everyNthFrame: 1 })
const script = JSON.parse(process.env.SCRIPT || '[["wait",4]]')
for (const [k, v, w] of script) {
  if (k === 'wait') await sleep(v * 1000)
  else if (k === 'tap') { await tap(v); await sleep((w ?? 3) * 1000) }
  else if (k === 'key') { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: v, code: v, windowsVirtualKeyCode: v === 'Escape' ? 27 : 0 }); await sleep((w ?? 1) * 1000) }
  else if (k === 'shot') { const s = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(here, v), Buffer.from(s.result.data, 'base64')) }
  else if (k === 'type') { await send('Input.insertText', { text: v }); await sleep((w ?? 1) * 1000) }
  else if (k === 'click') { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: v[0], y: v[1], button: 'left', clickCount: 1 }); await sleep((w ?? 1) * 1000) }
  else if (k === 'typeSlow') { for (const ch of v) { await send('Input.insertText', { text: ch }); await sleep(45) } await sleep((w ?? 0.5) * 1000) }
  else if (k === 'mark') console.log('MARK', v, ((Date.now() - capStart) / 1000).toFixed(2))
  else if (k === 'text') console.log((await js('document.body.innerText')).slice(0, 1500))
}
await send('Page.stopScreencast')
fs.writeFileSync(path.join(out, 'times.txt'), times.join('\n'))
console.log(n, 'frames over', times.at(-1), 's')
ws.close(); chrome.kill()
