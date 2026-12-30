// When the app may ask for a store rating — pure, so it is unit-tested
// (__tests__/reviewPlan.test.ts). lib/review.ts keeps the state and talks to
// the store.
//
// The rules (owner, 2026-12-30): only someone who has really used the app — a
// week since the first day we saw them AND opened on 5 different days — and at
// most once every 4 months. The stores add their own limits on top (Apple: 3 a
// year per person), and never say whether anything was shown or rated.
import { daysBetweenISO } from './format'

export const REVIEW_MIN_AGE_DAYS = 7
export const REVIEW_MIN_USE_DAYS = 5
export const REVIEW_GAP_DAYS = 120

export interface ReviewState {
  /** First day (YYYY-MM-DD) this phone was counted. */
  firstDay: string
  /** Last day counted, so a day counts once. */
  lastDay: string
  /** How many different days the app was opened. */
  days: number
  /** The day we last asked, or null. */
  askedOn: string | null
}

/** The state after the app was opened on `today`. */
export function withUse(state: ReviewState | null, today: string): ReviewState {
  if (!state) return { firstDay: today, lastDay: today, days: 1, askedOn: null }
  // `<=` and not `===`: a clock moved back must not count days again.
  if (today <= state.lastDay) return state
  return { ...state, lastDay: today, days: state.days + 1 }
}

export function mayAsk(state: ReviewState | null, today: string): boolean {
  if (!state) return false
  if (state.days < REVIEW_MIN_USE_DAYS) return false
  if (daysBetweenISO(state.firstDay, today) < REVIEW_MIN_AGE_DAYS) return false
  return !state.askedOn || daysBetweenISO(state.askedOn, today) >= REVIEW_GAP_DAYS
}

/** A finished shopping trip: a few things bought and nothing left to buy in
 *  the list being looked at. One item cleared is housekeeping, not a trip. */
export const REVIEW_MIN_BOUGHT = 3
export function isFinishedTrip(bought: number, leftToBuy: number): boolean {
  return bought >= REVIEW_MIN_BOUGHT && leftToBuy === 0
}
