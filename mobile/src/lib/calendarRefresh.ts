// Keep pulled Google / Apple events fresh without a "Sync now" tap.
//
// Before this, Google only synced on connect, on "Sync now" and right after an
// edit made in One Roof, and Apple only when the Calendar screen opened — so a
// meeting moved in Google/Apple on another device kept showing at its old time
// on Home (owner report, 2026-12-03). Now Home and Calendar call
// `useExternalCalendarRefresh` and pull on focus and when the app comes back
// from the background, at most once every 2 minutes across the whole app.
//
// Each device only syncs ITS user's connections (the Google sync endpoint runs
// for the caller; Apple is on-device). Another member's moved event updates
// when that member's phone opens the app.
import { useCallback, useEffect } from 'react'
import { useFocusEffect } from 'expo-router'
import { useRevalidateOnForeground } from '@/hooks/useCachedQuery'
import { getGoogleConnection, syncGoogleCalendar } from './googleCalendar'
import { getAppleConnection, syncAppleCalendar } from './appleCalendar'
import { createRefresher } from './calendarRefreshCore'

const MIN_GAP_MS = 2 * 60_000

async function syncLinked(): Promise<boolean> {
  const [google, apple] = await Promise.all([
    getGoogleConnection().catch(() => null),
    getAppleConnection().catch(() => null),
  ])
  const jobs: Promise<unknown>[] = []
  if (google) jobs.push(syncGoogleCalendar())
  if (apple) jobs.push(syncAppleCalendar())
  if (!jobs.length) return false
  const results = await Promise.allSettled(jobs)
  return results.some((r) => r.status === 'fulfilled')
}

const refresher = createRefresher(syncLinked, MIN_GAP_MS)

/** Pull the linked calendars now, unless that happened in the last 2 minutes. */
export function refreshExternalCalendars(opts?: { force?: boolean }): Promise<void> {
  return refresher.refresh(opts)
}

/** On focus and on return from the background, pull the linked calendars
 *  (throttled); `onSynced` runs after a pull so the screen re-reads its events. */
export function useExternalCalendarRefresh(onSynced: () => void): void {
  useEffect(() => refresher.subscribe(onSynced), [onSynced])
  useFocusEffect(
    useCallback(() => {
      void refresher.refresh()
    }, []),
  )
  useRevalidateOnForeground(() => {
    void refresher.refresh()
  })
}
