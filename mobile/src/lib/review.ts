// Asking for a store rating with the system's own star sheet (App Store /
// Google Play in-app review). The rules live in lib/reviewPlan.ts; screens call
// useReviewMoment() (hooks/useReviewMoment.ts) right after something went well.
//
// Never ask "do you like the app?" first, never offer anything for a rating and
// never open the star sheet from a button: both stores forbid it (a button
// opens the store page instead — openStoreReview). State is per phone.
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as StoreReview from 'expo-store-review'
import { Linking, Platform } from 'react-native'

import { track } from './analytics'
import { todayISO } from './format'
import { mayAsk, withUse, type ReviewState } from './reviewPlan'

const KEY = 'review.state.v1'

const STORE_URLS = Platform.select({
  ios: [
    'itms-apps://apps.apple.com/app/id6786347512?action=write-review',
    'https://apps.apple.com/app/id6786347512?action=write-review',
  ],
  default: [
    'market://details?id=one.roof.family.organizer',
    'https://play.google.com/store/apps/details?id=one.roof.family.organizer',
  ],
})

async function read(): Promise<ReviewState | null> {
  const raw = await AsyncStorage.getItem(KEY)
  return raw ? (JSON.parse(raw) as ReviewState) : null
}

/** Count today as a day of use. Called on launch and on every return. */
export async function noteUse(): Promise<void> {
  try {
    const state = await read()
    const next = withUse(state, todayISO())
    if (next !== state) await AsyncStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // A rating prompt is never worth an error.
  }
}

/** Ask, if the rules allow it. `stillGood` is checked last, right before the
 *  sheet: the person may have moved on while the state was being read. */
export async function maybeAskForReview(stillGood: () => boolean): Promise<void> {
  try {
    const state = await read()
    const today = todayISO()
    if (!state || !mayAsk(state, today)) return
    // False on TestFlight and on phones without the store.
    if (!(await StoreReview.isAvailableAsync()) || !stillGood()) return
    // Written BEFORE asking: a crash or a second moment must not ask again.
    await AsyncStorage.setItem(KEY, JSON.stringify({ ...state, askedOn: today }))
    await StoreReview.requestReview()
    track('review.requested')
  } catch {
    // Same: silent.
  }
}

/** Settings → "Rate One Roof": the store page, any time. */
export async function openStoreReview(): Promise<boolean> {
  for (const url of STORE_URLS) {
    try {
      await Linking.openURL(url)
      return true
    } catch {
      // No store app on this phone (a simulator): try the web page.
    }
  }
  return false
}
