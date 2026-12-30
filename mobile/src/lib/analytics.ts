// Centralized, typed event logging for the native app. Events are buffered and
// flushed in batches (every 10s, when the buffer fills, or when the app is
// backgrounded) into the shared `web_events` table — the same store the PWA
// used, so the admin activity feed sees native users too. Analytics must NEVER
// break the app: every failure is swallowed.
//
// Two kinds of events share the pipe:
//  • behavioral — session_start / screen_view / error (funnel + usage analytics)
//  • semantic   — typed domain actions (entry.created, nudge.sent, …) that say
//    precisely what the user did. These are what the activity feed renders; the
//    payload travels in `meta` (see lib/activityFeed.ts for the render catalog).
import { AppState, type AppStateStatus, Platform } from 'react-native'

import { supabase } from './supabase'

export type EventName =
  // behavioral
  | 'session_start'
  | 'screen_view'
  | 'error'
  // Money
  | 'entry.created'
  | 'entry.updated'
  | 'entry.deleted'
  | 'budget.created'
  | 'budget.visibility_changed'
  | 'period.deleted'
  // Shopping
  | 'shopping.added'
  | 'shopping.checked'
  | 'shopping.removed'
  | 'shopping.cleared'
  // Pets
  | 'pet.created'
  | 'pet.updated'
  | 'pet.deleted'
  | 'pet.event_logged'
  | 'pet.event_updated'
  | 'pet.event_deleted'
  | 'petcare.task_done'
  | 'petcare.task_added'
  | 'petcare.task_deleted'
  | 'pet.weight_logged'
  // Nudges
  | 'nudge.sent'
  // Roof: one per request (intent / via / where / ok — never what was said)
  | 'roof.asked'
  // The star sheet was requested (the store never says if it was shown).
  | 'review.requested'
  // Diagnostics, NOT domain actions — deliberately left out of SEMANTIC_EVENTS
  // so they never appear in the family activity feed. These exist because the
  // push fan-out failed silently for two months (see lib/pushFanout.ts); this
  // is the only place a device-side failure becomes visible from a desk.
  | 'push.fanout.failed'
  | 'push.fanout.retried'
  // Documents
  | 'doc.uploaded'
  | 'doc.replaced'
  | 'doc.opened'
  | 'doc.deleted'
  // Calendar
  | 'calendar.created'
  | 'calendar.updated'
  | 'calendar.deleted'
  // Family / admin
  | 'member.added'
  | 'profile.created'
  | 'profile.updated'
  // The invite funnel (2026-11-15): a household is only alive once a second
  // person joins, so each step from "created" to "joined" is counted.
  | 'household.created'
  | 'household.joined'
  | 'invite.shown'
  | 'invite.shared'
  | 'invite.skipped'
  | 'plan.changed'
  | 'apps.customized'

/**
 * Every semantic (non-behavioral) event, in display order. The admin "Feature
 * usage" view lists all of these with their counts — including zeros — so you
 * can see at a glance what's used and what isn't. Keep in sync with EventName
 * and the render CATALOG in lib/activityFeed.ts.
 */
export const SEMANTIC_EVENTS: EventName[] = [
  'entry.created',
  'entry.updated',
  'entry.deleted',
  'budget.created',
  'budget.visibility_changed',
  'period.deleted',
  'shopping.added',
  'shopping.checked',
  'shopping.removed',
  'shopping.cleared',
  'pet.created',
  'pet.updated',
  'pet.deleted',
  'pet.event_logged',
  'pet.event_updated',
  'pet.event_deleted',
  'petcare.task_done',
  'petcare.task_added',
  'petcare.task_deleted',
  'pet.weight_logged',
  'nudge.sent',
  'roof.asked',
  'doc.uploaded',
  'doc.replaced',
  'doc.opened',
  'doc.deleted',
  'calendar.created',
  'calendar.updated',
  'calendar.deleted',
  'member.added',
  'profile.created',
  'profile.updated',
  'household.created',
  'household.joined',
  'invite.shown',
  'invite.shared',
  'invite.skipped',
  'plan.changed',
  'apps.customized',
]

interface EventInsert {
  user_email: string
  session_id: string
  type: string
  path: string | null
  target: string | null
  meta?: Record<string, unknown> | null
}

let email: string | null = null
let session: string | null = null
let buffer: EventInsert[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let installed = false

/** One session per cold start (the JS context lives across screen navigations). */
function sessionId(): string {
  if (!session) session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return session
}

function scheduleFlush(): void {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flush()
  }, 10_000)
}

async function flush(): Promise<void> {
  if (!buffer.length) return
  const batch = buffer
  buffer = []
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  try {
    // household_id + created_at are stamped by column defaults; RLS checks that
    // user_email matches the caller's JWT, so we pass it explicitly.
    await supabase.from('web_events').insert(batch)
  } catch {
    // drop the batch — analytics never interrupts the user
  }
}

function push(type: string, fields: Partial<EventInsert> = {}): void {
  if (!email) return
  buffer.push({
    user_email: email,
    session_id: sessionId(),
    type,
    path: fields.path ?? null,
    target: fields.target ?? null,
    meta: fields.meta ?? null,
  })
}

/** Log a semantic or behavioral event. No-op until initAnalytics sets the user. */
/** Fields that carry what the family TYPED (document titles, event names,
 *  pet names, list items, amounts, emails). `web_events` is readable by the
 *  global super-admin, so those never leave the phone: the event keeps its
 *  shape (kind, category, from…) and the content becomes a length. */
const CONTENT_KEYS = new Set(['title', 'name', 'label', 'item', 'email', 'amount', 'weight', 'text', 'pet'])

function scrubMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return meta
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(meta)) {
    if (!CONTENT_KEYS.has(k)) out[k] = v
    else if (typeof v === 'string') out[`${k}_len`] = v.length
  }
  return out
}

/** Which fields of a form were filled and which were left empty — the field
 *  NAMES only, never what was typed (admin feed: "filled photo, birthday;
 *  left breed, weight empty"). */
export function fieldsUsed(obj: Record<string, unknown>): { filled: string[]; empty: string[] } {
  const filled: string[] = []
  const empty: string[] = []
  for (const [k, v] of Object.entries(obj)) {
    const has = v != null && v !== '' && v !== false && !(Array.isArray(v) && v.length === 0)
    ;(has ? filled : empty).push(k)
  }
  return { filled, empty }
}

export function track(type: EventName, meta?: Record<string, unknown>): void {
  push(type, { meta: scrubMeta(meta) })
  if (buffer.length >= 20) void flush()
  else scheduleFlush()
}

/** Behavioral: a screen was viewed (feeds usage analytics, not the activity feed). */
export function trackScreen(path: string): void {
  push('screen_view', { path })
  scheduleFlush()
}

/** Strip credentials that libraries routinely bake into thrown messages and
 *  stacks — a failed fetch will happily quote the whole URL, query string and
 *  Authorization header. `web_events` is readable by the GLOBAL super-admin, so
 *  anything landing here is effectively long-lived shared storage. */
function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[\w.\-~+/]+=*/gi, '$1[redacted]')
    .replace(/((?:access|refresh|provider|id)_token["'\s:=]+)[\w.\-~+/]+=*/gi, '$1[redacted]')
    .replace(/((?:apikey|api_key|access_token|token)=)[^&\s"']+/gi, '$1[redacted]')
    // Bare JWTs (header.payload.signature) that appear without a labelled key.
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted-jwt]')
}

/** Report a caught/fatal error. Flushes immediately — the app may be dying. */
export function trackError(error: unknown, extra: Record<string, unknown> = {}): void {
  const err = error instanceof Error ? error : new Error(String(error))
  push('error', {
    target: redact(err.message).slice(0, 200),
    meta: { stack: err.stack ? redact(err.stack).slice(0, 2000) : undefined, ...extra },
  })
  void flush()
}

type RNErrorUtils = {
  getGlobalHandler: () => (error: unknown, isFatal?: boolean) => void
  setGlobalHandler: (handler: (error: unknown, isFatal?: boolean) => void) => void
}

/** Wire up the signed-in user. Safe to call repeatedly (e.g. on profile change);
 *  listeners + the session_start event install only once per cold start. */
export function initAnalytics(userEmail: string): void {
  email = userEmail
  if (installed) return
  installed = true

  // Report the REAL platform. This was hardcoded 'ios' from the iOS-only days,
  // so every Android session logged itself as an iPhone — which makes a
  // cross-platform bug practically undebuggable from web_events.
  track('session_start', { platform: Platform.OS })

  // Flush when the app leaves the foreground — iOS may suspend it.
  AppState.addEventListener('change', (next: AppStateStatus) => {
    if (next === 'background' || next === 'inactive') void flush()
  })

  // Capture fatal JS errors, then defer to the previous handler.
  const errorUtils = (globalThis as { ErrorUtils?: RNErrorUtils }).ErrorUtils
  if (errorUtils) {
    const prev = errorUtils.getGlobalHandler()
    errorUtils.setGlobalHandler((e, isFatal) => {
      trackError(e, { fatal: !!isFatal, source: 'global' })
      prev(e, isFatal)
    })
  }
}

/** On sign-out: flush what we have and forget the user so the next account
 *  signing in on the same JS context isn't attributed the previous one's events. */
export function resetAnalytics(): void {
  void flush()
  email = null
}
