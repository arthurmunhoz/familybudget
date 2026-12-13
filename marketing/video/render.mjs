// Renders a scene HTML (a page exposing window.seek(t) and window.DURATION)
// with headless Chrome over the DevTools protocol.
//   node render.mjs <scene.html> video <out.mp4> [fps]
//   node render.mjs <scene.html> stills <t1,t2,...> [prefix] [x,y,w,h] [scale]
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const WebSocket = require(path.resolve(here, '../../mobile/node_modules/ws'))

const [scene, mode, a2, a3, a4, a5] = process.argv.slice(2)
const W = 1080, H = 1920, PORT = 9333 + Math.floor(Math.random() * 500)
const profile = path.join(here, 'out', '.chrome-' + PORT)
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--hide-scrollbars', `--window-size=${W},${H}`,
  '--allow-file-access-from-files', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function target() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
      const page = list.find((x) => x.type === 'page')
      if (page) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(200)
  }
  throw new Error('Chrome did not start')
}
const ws = new WebSocket(await target(), { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 })
await new Promise((r) => ws.on('open', r))
let id = 0
const pending = new Map()
const errors = []
ws.on('message', (m) => {
  const d = JSON.parse(m)
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) }
  if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text)
})
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
const done = async () => {
  ws.close(); chrome.kill()
  // Chrome is still flushing its profile for a moment after the kill.
  for (let i = 0; i < 10; i++) { await sleep(300); try { fs.rmSync(profile, { recursive: true, force: true }); break } catch {} }
}

await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false })
await send('Runtime.enable')
await send('Page.enable')
await send('Page.navigate', { url: 'file://' + path.join(here, scene) + '?t=0' })
await sleep(1200)
await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => 1)', awaitPromise: true })
const seek = async (t) => {
  const r = await send('Runtime.evaluate', { expression: `window.seek(${t})`, awaitPromise: true })
  if (r.result.exceptionDetails) errors.push(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text)
}

if (mode === 'stills') {
  fs.mkdirSync(path.join(here, 'out', 'stills'), { recursive: true })
  const prefix = a3 || 's'
  const clip = a4 ? a4.split(',').map(Number) : null
  const scale = Number(a5) || 1
  let n = 0
  for (const t of a2.split(',').map(Number)) {
    await seek(t)
    const shot = await send('Page.captureScreenshot', {
      format: 'jpeg', quality: 90,
      ...(clip ? { clip: { x: clip[0], y: clip[1], width: clip[2], height: clip[3], scale } } : {}),
    })
    fs.writeFileSync(path.join(here, 'out', 'stills', `${prefix}_${String(++n).padStart(2, '0')}.jpg`), Buffer.from(shot.result.data, 'base64'))
  }
  console.log(`${n} stills`)
} else {
  const fps = Number(a3) || 30
  const dur = (await send('Runtime.evaluate', { expression: 'window.DURATION' })).result.result.value
  const frames = Math.round(dur * fps)
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'medium', '-movflags', '+faststart', path.join(here, a2)], { stdio: ['pipe', 'inherit', 'inherit'] })
  for (let f = 0; f < frames; f++) {
    await seek(f / fps)
    const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 96 })
    if (!ff.stdin.write(Buffer.from(shot.result.data, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r))
  }
  ff.stdin.end()
  await new Promise((r) => ff.on('close', r))
  console.log(`${frames} frames → ${a2}`)
}
if (errors.length) console.log('PAGE ERRORS:\n' + [...new Set(errors)].slice(0, 5).join('\n'))
await done()
