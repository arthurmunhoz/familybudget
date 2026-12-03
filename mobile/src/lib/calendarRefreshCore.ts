// Throttle + fan-out for "pull the linked Google / Apple calendars now" (no
// imports, so it's testable without Supabase). lib/calendarRefresh.ts wires it
// to the real sync functions.
//
// - `refresh()` runs the sync at most once per `minGapMs`; a call while one is
//   running joins it instead of starting another.
// - When a run actually synced something (`run` resolved true), every
//   subscriber is told, so each mounted screen re-reads calendar_events.

export interface Refresher {
  refresh(opts?: { force?: boolean }): Promise<void>
  subscribe(fn: () => void): () => void
}

export function createRefresher(
  run: () => Promise<boolean>,
  minGapMs: number,
  now: () => number = Date.now,
): Refresher {
  let lastStart = -Infinity
  let inflight: Promise<void> | null = null
  const subs = new Set<() => void>()

  return {
    refresh({ force = false } = {}) {
      if (inflight) return inflight
      if (!force && now() - lastStart < minGapMs) return Promise.resolve()
      lastStart = now()
      inflight = run()
        .then((synced) => {
          if (synced) for (const fn of [...subs]) fn()
        })
        .catch(() => {})
        .finally(() => {
          inflight = null
        })
      return inflight
    },
    subscribe(fn) {
      subs.add(fn)
      return () => {
        subs.delete(fn)
      }
    },
  }
}
