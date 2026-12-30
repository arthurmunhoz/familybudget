/** When the app may ask for a store rating (lib/reviewPlan.ts). */
import { addDaysISO } from '@/lib/format'
import { isFinishedTrip, mayAsk, withUse, type ReviewState } from '@/lib/reviewPlan'

const D0 = '2027-01-01'
const day = (n: number) => addDaysISO(D0, n)
const openedOn = (...ns: number[]) =>
  ns.reduce<ReviewState | null>((s, n) => withUse(s, day(n)), null)

describe('days of use', () => {
  test('a day counts once, however often the app is opened', () => {
    expect(openedOn(0, 0, 0, 1, 1)?.days).toBe(2)
  })
  test('a clock moved back counts nothing', () => {
    expect(openedOn(3, 1, 2)?.days).toBe(1)
  })
})

describe('mayAsk', () => {
  test('never on a phone with no history', () => {
    expect(mayAsk(null, D0)).toBe(false)
  })
  test('not in the first week, even when opened every day', () => {
    expect(mayAsk(openedOn(0, 1, 2, 3, 4, 5, 6), day(6))).toBe(false)
    expect(mayAsk(openedOn(0, 1, 2, 3, 4, 5, 6, 7), day(7))).toBe(true)
  })
  test('not before 5 different days, however old', () => {
    expect(mayAsk(openedOn(0, 10, 20, 30), day(30))).toBe(false)
    expect(mayAsk(openedOn(0, 10, 20, 30, 40), day(40))).toBe(true)
  })
  test('once asked, waits 120 days', () => {
    const asked = { ...openedOn(0, 1, 2, 3, 8)!, askedOn: day(8) }
    expect(mayAsk(asked, day(8))).toBe(false)
    expect(mayAsk(asked, day(127))).toBe(false)
    expect(mayAsk(asked, day(128))).toBe(true)
  })
})

test('a finished trip is a few things bought and nothing left', () => {
  expect(isFinishedTrip(3, 0)).toBe(true)
  expect(isFinishedTrip(2, 0)).toBe(false)
  expect(isFinishedTrip(8, 1)).toBe(false)
})
