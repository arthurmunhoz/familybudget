// Modo Casa — keeps an always-on device on the current version (2026-12-30).
// A wall tablet never navigates, so it ran the build it was opened with for
// days: a week of logs showed it still on one from before 22 Dec. When nobody
// is using it, compare the build being served with the one running and reload.
import { useEffect, useRef } from 'react'
import { lsGet, lsSet } from './util'

const CHECK_MS = 15 * 60_000
/** The same build is not tried again for this long (a reload that came back
 *  with the old page — a proxy, the offline shell — must not loop). */
const RETRY_MS = 6 * 60 * 60_000
const TRIED_KEY = 'casa.update.tried'
const RESUME_KEY = 'casa.update.resume'

/** The entry script names the whole build: it holds the hashed names of every
 *  lazy chunk, so any change to the app changes it (a landing-only deploy
 *  doesn't). */
const ENTRY = /\/assets\/casa-[\w-]+\.js/

const running = (): string | null => {
  for (const s of document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const m = s.src.match(ENTRY)
    if (m) return m[0]
  }
  return null // dev server
}

async function served(): Promise<string | null> {
  try {
    // `no-store` also tells sw.js to stay out of it.
    const res = await fetch('/casa', { cache: 'no-store' })
    return res.ok ? ((await res.text()).match(ENTRY)?.[0] ?? null) : null
  } catch {
    return null
  }
}

/** Chromium carries "this page was touched" over a reload, so the mic and the
 *  sounds keep working with nobody there (checked 2026-12-30). Safari isn't
 *  known to: there a device listening for "Oi Casa" is left alone. */
const audioSurvives = () => /\bChrome\//.test(navigator.userAgent)

type Resume = { frame: boolean; full: boolean }

/** What was on screen before our own reload (read once per page load). */
let resume: Resume | null | undefined
export function resumed(): Resume | null {
  if (resume === undefined) {
    resume = null
    try {
      const raw = sessionStorage.getItem(RESUME_KEY)
      sessionStorage.removeItem(RESUME_KEY)
      if (raw) resume = JSON.parse(raw) as Resume
    } catch {
      /* private mode */
    }
  }
  return resume
}

/** `quiet`: nobody is using the device; `frame`: the photos are up. */
export function useAutoUpdate(state: () => { quiet: boolean; frame: boolean }) {
  const ref = useRef(state)
  ref.current = state
  useEffect(() => {
    const mine = running()
    if (!mine) return
    const check = async () => {
      if (!ref.current().quiet) return
      if (lsGet('casa.wake') === 'on' && !audioSurvives()) return
      const next = await served()
      if (!next || next === mine) return
      const [tried, at] = (lsGet(TRIED_KEY) ?? '').split('|')
      if (tried === next && Date.now() - Number(at) < RETRY_MS) return
      const now = ref.current() // someone may have come while it was fetched
      if (!now.quiet) return
      lsSet(TRIED_KEY, `${next}|${Date.now()}`)
      try {
        sessionStorage.setItem(RESUME_KEY, JSON.stringify({ frame: now.frame, full: !!document.fullscreenElement } satisfies Resume))
      } catch {
        /* private mode */
      }
      location.reload()
    }
    const id = setInterval(() => void check(), CHECK_MS)
    return () => clearInterval(id)
  }, [])
  // A reload leaves full screen and only a touch may ask for it again.
  useEffect(() => {
    if (!resumed()?.full) return
    const back = () => {
      if (!document.fullscreenElement) void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {})
    }
    window.addEventListener('click', back, { once: true, capture: true })
    return () => window.removeEventListener('click', back, { capture: true })
  }, [])
}
