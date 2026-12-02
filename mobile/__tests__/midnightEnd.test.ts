/**
 * A timed event that ends at exactly midnight (Google sends "7 PM – 12 AM" as
 * ending 00:00 the next day) belongs only to its start day: it must not show on
 * the next day, its block runs to the bottom of the day, and it isn't "over"
 * on the Home before it starts. Device report 2026-12-02: a Football game on
 * Sun 13, 7 PM–12 AM, also showed on Mon 14.
 */
import { timedBlocks } from '@/apps/calendar/calendarLayout'
import { endHM, endsAtMidnight, lastDay, occurrencesByDay, occurrencesInRange } from '@/lib/calendar'
import type { CalendarEvent } from '@/lib/types'

function ev(p: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: 'g1',
    title: 'Football game',
    start_date: '2026-12-13',
    end_date: '2026-12-14',
    all_day: false,
    start_time: '19:00:00',
    end_time: '00:00:00',
    recurrence: 'none',
    recurrence_until: null,
    ...p,
  } as CalendarEvent
}

describe('events ending at midnight', () => {
  const game = ev({})

  it('occupies only its start day', () => {
    expect(endsAtMidnight(game)).toBe(true)
    expect(lastDay(game)).toBe('2026-12-13')
    const byDay = occurrencesByDay([game], '2026-12-01', '2026-12-31')
    expect([...byDay.keys()]).toEqual(['2026-12-13'])
    expect(occurrencesInRange([game], '2026-12-14', '2026-12-14')).toEqual([])
  })

  it('draws to the end of the day, not as a zero-length block', () => {
    const [o] = occurrencesInRange([game], '2026-12-13', '2026-12-13')
    expect(timedBlocks([o], '2026-12-13')[0]).toMatchObject({ start: 19 * 60, end: 1440 })
  })

  it('is not "ended" earlier in its own day', () => {
    expect(endHM(game)).toBe('24:00')
    expect(endHM(game)! <= '20:30').toBe(false)
  })

  it('keeps a real overnight event on both days', () => {
    const late = ev({ end_time: '02:00:00' })
    expect(endsAtMidnight(late)).toBe(false)
    expect([...occurrencesByDay([late], '2026-12-01', '2026-12-31').keys()]).toEqual(['2026-12-13', '2026-12-14'])
  })

  it('leaves all-day and same-day events alone', () => {
    expect(endsAtMidnight(ev({ all_day: true, start_time: null, end_time: null }))).toBe(false)
    expect(endsAtMidnight(ev({ end_date: '2026-12-13', end_time: '00:00:00' }))).toBe(false)
  })

  it('a weekly series ending at midnight repeats on the start weekday only', () => {
    const weekly = ev({ recurrence: 'weekly' })
    const days = [...occurrencesByDay([weekly], '2026-12-13', '2026-12-27').keys()]
    expect(days).toEqual(['2026-12-13', '2026-12-20', '2026-12-27'])
  })
})
