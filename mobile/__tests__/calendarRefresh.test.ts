import { createRefresher } from '../src/lib/calendarRefreshCore'

function setup(result: boolean | Error = true) {
  let t = 0
  let calls = 0
  let release: () => void = () => {}
  const run = () => {
    calls++
    return new Promise<boolean>((res, rej) => {
      release = () => (result instanceof Error ? rej(result) : res(result))
    })
  }
  const r = createRefresher(run, 120_000, () => t)
  return {
    r,
    calls: () => calls,
    release: () => release(),
    advance: (ms: number) => {
      t += ms
    },
  }
}

describe('createRefresher', () => {
  it('runs on the first call and tells subscribers after a sync', async () => {
    const s = setup(true)
    const seen = jest.fn()
    s.r.subscribe(seen)
    const p = s.r.refresh()
    expect(s.calls()).toBe(1)
    s.release()
    await p
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('joins a run in flight instead of starting another', async () => {
    const s = setup(true)
    const a = s.r.refresh()
    const b = s.r.refresh()
    expect(b).toBe(a)
    expect(s.calls()).toBe(1)
    s.release()
    await a
  })

  it('skips calls within the gap, runs again after it', async () => {
    const s = setup(true)
    const p = s.r.refresh()
    s.release()
    await p
    s.advance(60_000)
    await s.r.refresh()
    expect(s.calls()).toBe(1)
    s.advance(61_000)
    const q = s.r.refresh()
    expect(s.calls()).toBe(2)
    s.release()
    await q
  })

  it('force ignores the gap', async () => {
    const s = setup(true)
    const p = s.r.refresh()
    s.release()
    await p
    const q = s.r.refresh({ force: true })
    expect(s.calls()).toBe(2)
    s.release()
    await q
  })

  it('does not notify when nothing was linked, and swallows errors', async () => {
    const none = setup(false)
    const seen = jest.fn()
    none.r.subscribe(seen)
    const p = none.r.refresh()
    none.release()
    await p
    expect(seen).not.toHaveBeenCalled()

    const bad = setup(new Error('offline'))
    bad.r.subscribe(seen)
    const q = bad.r.refresh()
    bad.release()
    await expect(q).resolves.toBeUndefined()
    expect(seen).not.toHaveBeenCalled()
  })

  it('unsubscribe stops notifications', async () => {
    const s = setup(true)
    const seen = jest.fn()
    const off = s.r.subscribe(seen)
    off()
    const p = s.r.refresh()
    s.release()
    await p
    expect(seen).not.toHaveBeenCalled()
  })
})
