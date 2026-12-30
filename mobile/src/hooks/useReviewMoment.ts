// Something just went well (a shopping trip finished, a pet's day complete):
// maybe ask for a store rating, after a short beat so the screen's own
// confirmation is seen first. Leaving the screen, typing or putting the app
// away in the meantime cancels it — it never lands on top of another task.
import { useCallback, useEffect, useRef } from 'react'
import { AppState, Keyboard } from 'react-native'
import { useFocusEffect } from 'expo-router'

import { maybeAskForReview, noteUse } from '@/lib/review'

const BEAT_MS = 1800

export function useReviewMoment(): () => void {
  const focused = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useFocusEffect(
    useCallback(() => {
      focused.current = true
      return () => {
        focused.current = false
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
      }
    }, []),
  )

  return useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      void maybeAskForReview(
        () => focused.current && AppState.currentState === 'active' && !Keyboard.isVisible(),
      )
    }, BEAT_MS)
  }, [])
}

/** Mounted once (AnalyticsBridge): counts the days a signed-in person opens the app. */
export function useCountDaysOfUse(signedIn: boolean): void {
  useEffect(() => {
    if (!signedIn) return
    void noteUse()
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void noteUse()
    })
    return () => sub.remove()
  }, [signedIn])
}
