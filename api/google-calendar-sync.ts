// Vercel function: two-way sync between One Roof's calendar_events and each
// linked Google Calendar. Two callers:
//   • Vercel Cron (Authorization: Bearer CRON_SECRET) → syncs every connection.
//   • A signed-in user (Supabase JWT) → syncs only their own connection.
//
// Per connection we PUSH first, then PULL:
//   PUSH  One Roof events the connecting user created (source='oneroof',
//         created_by = user) → Google: create/update by google_event_id, and
//         delete anything in calendar_deletions. Timed events are sent in the
//         USER's time zone (see `time_zone` below); simple recurrence maps to an RRULE.
//   PULL  Google events → calendar_events (source='google', owner_email = the
//         connecting user so they show in that member's color), within a
//         -30d..+180d window, pruning events removed from Google. Our own pushed
//         events (and their recurring instances) are skipped to avoid echo.
//
// TIME ZONES: One Roof stores timed events as wall-clock time (start_date +
// start_time, no offset) — "4 PM" means 4 PM where the person lives. Google
// needs a zone to turn that into an instant. It used to be the Google
// calendar's own setting, which is UTC on many accounts that never opened
// Google Calendar on the web — so a 4 PM game showed at 11 AM in New York.
// The app now sends its device zone as `time_zone` in the POST body; it is
// stored in google_calendar_connections.time_zone and used for BOTH push and
// pull (events.list `timeZone` makes Google render dateTimes in that zone).
// The cron (every 5 min, vercel.json) has no device, so it uses the stored
// zone; a connection with none stored is SKIPPED by the cron until the app syncs.
//
// Env (Vercel): VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
// GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CRON_SECRET.
import { createClient } from '@supabase/supabase-js'
import { timingSafeEqual } from 'node:crypto'

/** Constant-time string compare for shared secrets (length is not secret). */
function secretEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

type Conn = {
  user_email: string
  household_id: string
  access_token: string | null
  refresh_token: string
  token_expiry: string | null
  calendar_id: string
  time_zone: string | null
}

const MS_PER_DAY = 86_400_000

/** A real IANA zone name, or null. */
function validTz(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > 64) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v })
    return v
  } catch {
    return null
  }
}
const API = 'https://www.googleapis.com/calendar/v3'
const enc = encodeURIComponent

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10)
}
function addDaysISO(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * MS_PER_DAY).toISOString().slice(0, 10)
}

// --- Google event ⇄ our row mapping -----------------------------------------

type Mapped = {
  google_event_id: string
  title: string
  start_date: string
  end_date: string
  all_day: boolean
  start_time: string | null
  end_time: string | null
  location: string | null
  notes: string | null
  attendees: { name: string; status: string; organizer?: true }[] | null
  organizer: string | null
  meeting_url: string | null
}

/** Names only — the household reads these rows (migration 122). */
function attendeesFrom(item: any): Mapped['attendees'] {
  const list = Array.isArray(item.attendees) ? item.attendees : []
  if (!list.length) return null
  return list
    .filter((a: any) => !a.resource)
    .slice(0, 50)
    .map((a: any) => ({
      name: String(a.displayName || a.email || '?'),
      status: String(a.responseStatus || 'needsAction'),
      ...(a.organizer ? { organizer: true as const } : {}),
    }))
}

function meetingUrlFrom(item: any): string | null {
  if (typeof item.hangoutLink === 'string') return item.hangoutLink
  const eps = item.conferenceData?.entryPoints
  const video = Array.isArray(eps) ? eps.find((e: any) => e.entryPointType === 'video' && e.uri) : null
  return video ? String(video.uri) : null
}

/** A Google dateTime ("2026-12-08T18:00:00Z", "…T13:00:00-05:00") as the
 *  wall-clock date + time in `zone`. Google does NOT reliably render dateTimes
 *  in the events.list `timeZone`: an event keeps its own zone / offset (the
 *  calendar's when it was made — UTC on many accounts), so slicing the string
 *  read a 1 PM New York dentist as 6 PM. Convert the INSTANT instead. */
function wallClock(dt: string, zone: string | null): { date: string; time: string } {
  if (zone) {
    const ms = Date.parse(dt)
    if (!Number.isNaN(ms)) {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', {
          timeZone: zone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        })
          .formatToParts(new Date(ms))
          .map((p) => [p.type, p.value]),
      )
      const hh = parts.hour === '24' ? '00' : parts.hour
      return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${hh}:${parts.minute}:${parts.second}` }
    }
  }
  return { date: dt.slice(0, 10), time: dt.slice(11, 19) }
}

function mapFromGoogle(item: any, zone: string | null): Mapped {
  const allDay = !!item.start?.date
  let start_date: string
  let end_date: string
  let start_time: string | null = null
  let end_time: string | null = null
  if (allDay) {
    start_date = item.start.date
    end_date = item.end?.date ? addDaysISO(item.end.date, -1) : start_date // end.date is exclusive
    if (end_date < start_date) end_date = start_date
  } else {
    const s = wallClock(item.start.dateTime, zone)
    const e = item.end?.dateTime ? wallClock(item.end.dateTime, zone) : null
    start_date = s.date
    start_time = s.time
    end_date = e ? e.date : start_date
    end_time = e ? e.time : null
  }
  return {
    google_event_id: item.id,
    title: item.summary || '(no title)',
    start_date,
    end_date,
    all_day: allDay,
    start_time,
    end_time,
    location: item.location ?? null,
    notes: item.description ?? null,
    attendees: attendeesFrom(item),
    organizer: item.organizer ? String(item.organizer.displayName || item.organizer.email || '') || null : null,
    meeting_url: meetingUrlFrom(item),
  }
}

function rrule(ev: any): string | null {
  const freq: Record<string, string> = {
    daily: 'DAILY',
    weekly: 'WEEKLY',
    monthly: 'MONTHLY',
    yearly: 'YEARLY',
  }
  const f = freq[ev.recurrence]
  if (!f) return null
  let r = `RRULE:FREQ=${f}`
  if (ev.recurrence_until) r += `;UNTIL=${ev.recurrence_until.replace(/-/g, '')}`
  return r
}

function mapToGoogle(ev: any, tz: string | null): any {
  const body: any = {
    summary: ev.title,
    location: ev.location || undefined,
    description: ev.notes || undefined,
  }
  if (ev.all_day) {
    body.start = { date: ev.start_date }
    body.end = { date: addDaysISO(ev.end_date || ev.start_date, 1) } // exclusive
  } else {
    const st = (ev.start_time || '09:00:00').slice(0, 8)
    const et = (ev.end_time || ev.start_time || '10:00:00').slice(0, 8)
    body.start = { dateTime: `${ev.start_date}T${st}`, timeZone: tz || undefined }
    body.end = { dateTime: `${ev.end_date || ev.start_date}T${et}`, timeZone: tz || undefined }
  }
  const r = rrule(ev)
  if (r) body.recurrence = [r]
  return body
}

// --- Google API helpers ------------------------------------------------------

async function getAccessToken(db: any, conn: Conn, id: string, secret: string): Promise<string> {
  const now = Date.now()
  if (conn.access_token && conn.token_expiry && Date.parse(conn.token_expiry) > now + 60_000) {
    return conn.access_token
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: id,
      client_secret: secret,
      refresh_token: conn.refresh_token,
      grant_type: 'refresh_token',
    }),
  })
  if (!r.ok) {
    const body = await r.text()
    // Google returns JSON like {"error":"invalid_grant","error_description":"..."} —
    // surface a short, human-readable reason instead of the raw body (this
    // string ends up stored in last_error and shown directly in the app).
    let reason = body
    try {
      const j = JSON.parse(body)
      reason = j.error === 'invalid_grant' ? 'TOKEN_EXPIRED' : j.error_description || j.error || body
    } catch {
      /* not JSON — keep the raw text */
    }
    throw new Error(reason)
  }
  const j = await r.json()
  await db
    .from('google_calendar_connections')
    .update({
      access_token: j.access_token,
      token_expiry: new Date(now + (j.expires_in ?? 3500) * 1000).toISOString(),
    })
    .eq('user_email', conn.user_email)
  return j.access_token
}

async function listEvents(
  access: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
  zone: string | null,
) {
  const items: any[] = []
  let pageToken: string | undefined
  let timeZone: string | null = null
  do {
    const u = new URL(`${API}/calendars/${enc(calendarId)}/events`)
    u.searchParams.set('singleEvents', 'true')
    u.searchParams.set('orderBy', 'startTime')
    u.searchParams.set('timeMin', timeMin)
    u.searchParams.set('timeMax', timeMax)
    u.searchParams.set('maxResults', '2500')
    u.searchParams.set('showDeleted', 'false')
    if (zone) u.searchParams.set('timeZone', zone)
    if (pageToken) u.searchParams.set('pageToken', pageToken)
    const r = await fetch(u.toString(), { headers: { Authorization: `Bearer ${access}` } })
    if (!r.ok) throw new Error(`events.list ${r.status}: ${await r.text()}`)
    const j = await r.json()
    timeZone = j.timeZone ?? timeZone
    for (const it of j.items ?? []) {
      if (it.status !== 'cancelled' && (it.start?.date || it.start?.dateTime)) items.push(it)
    }
    pageToken = j.nextPageToken
  } while (pageToken)
  return { items, timeZone }
}

async function insertEvent(access: string, calendarId: string, body: any): Promise<string> {
  const r = await fetch(`${API}/calendars/${enc(calendarId)}/events`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`events.insert ${r.status}: ${await r.text()}`)
  return (await r.json()).id
}

async function patchEvent(
  access: string,
  calendarId: string,
  eventId: string,
  body: any,
): Promise<string> {
  const r = await fetch(`${API}/calendars/${enc(calendarId)}/events/${enc(eventId)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  // Event was deleted on Google's side → recreate it so the edit isn't lost.
  if (r.status === 404 || r.status === 410) return insertEvent(access, calendarId, body)
  if (!r.ok) throw new Error(`events.patch ${r.status}: ${await r.text()}`)
  return (await r.json()).id
}

/** PATCH a Google-owned event the user edited in One Roof; returns Google's
 *  updated item, or null when Google refuses (e.g. a meeting the user doesn't
 *  organise → 403) or the event is gone. */
async function patchPulled(access: string, calendarId: string, eventId: string, body: any): Promise<any | null> {
  const r = await fetch(`${API}/calendars/${enc(calendarId)}/events/${enc(eventId)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) return null
  return r.json()
}

async function deleteEvent(access: string, calendarId: string, eventId: string): Promise<void> {
  const r = await fetch(`${API}/calendars/${enc(calendarId)}/events/${enc(eventId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${access}` },
  })
  if (!r.ok && r.status !== 404 && r.status !== 410) {
    throw new Error(`events.delete ${r.status}: ${await r.text()}`)
  }
}

function pullChanged(cur: any, m: Mapped): boolean {
  const t = (v: string | null) => (v ? v.slice(0, 8) : null)
  return (
    cur.title !== m.title ||
    cur.start_date !== m.start_date ||
    cur.end_date !== m.end_date ||
    cur.all_day !== m.all_day ||
    t(cur.start_time) !== m.start_time ||
    t(cur.end_time) !== m.end_time ||
    (cur.location ?? null) !== m.location ||
    (cur.notes ?? null) !== m.notes ||
    JSON.stringify(cur.attendees ?? null) !== JSON.stringify(m.attendees) ||
    (cur.organizer ?? null) !== m.organizer ||
    (cur.meeting_url ?? null) !== m.meeting_url
  )
}

// --- one connection ----------------------------------------------------------

async function syncConnection(
  db: any,
  conn: Conn,
  clientId: string,
  clientSecret: string,
  deviceTz: string | null,
) {
  const winStart = addDaysISO(todayUTC(), -30)
  const winEnd = addDaysISO(todayUTC(), 180)
  const access = await getAccessToken(db, conn, clientId, clientSecret)

  // The user's zone (see TIME ZONES at the top): the device's on a signed-in
  // call, else the stored one. Asking Google for that zone makes pulled
  // dateTimes come back as the user's wall-clock time.
  const userTz = deviceTz || validTz(conn.time_zone)
  const { items: rawItems, timeZone } = await listEvents(
    access,
    conn.calendar_id,
    `${winStart}T00:00:00Z`,
    `${winEnd}T23:59:59Z`,
    userTz,
  )
  const tz = userTz || timeZone
  // The zone changed (first call from a fixed client, or the user moved):
  // events already in Google were placed with the old zone — re-send them.
  const tzChanged = !!conn.time_zone && !!tz && tz !== conn.time_zone

  // ---- PUSH: One Roof → Google -------------------------------------------
  const { data: mine } = await db
    .from('calendar_events')
    .select(
      'id, title, start_date, end_date, all_day, start_time, end_time, location, notes, recurrence, recurrence_until, google_event_id, synced_at, updated_at',
    )
    .eq('household_id', conn.household_id)
    .eq('source', 'oneroof')
    .eq('created_by', conn.user_email)
  let pushed = 0
  for (const ev of mine ?? []) {
    const needs =
      tzChanged ||
      !ev.google_event_id ||
      !ev.synced_at ||
      (ev.updated_at && Date.parse(ev.updated_at) > Date.parse(ev.synced_at))
    if (!needs) continue
    const body = mapToGoogle(ev, tz)
    const gid = ev.google_event_id
      ? await patchEvent(access, conn.calendar_id, ev.google_event_id, body)
      : await insertEvent(access, conn.calendar_id, body)
    await db
      .from('calendar_events')
      .update({
        google_event_id: gid,
        google_calendar_id: conn.calendar_id,
        synced_at: new Date().toISOString(),
      })
      .eq('id', ev.id)
    pushed++
  }

  // Deletions tombstoned by this user → remove from Google, then clear.
  const { data: tombs } = await db
    .from('calendar_deletions')
    .select('id, google_event_id, google_calendar_id')
    .eq('household_id', conn.household_id)
    .eq('user_email', conn.user_email)
  let deleted = 0
  const deletedGids = new Set<string>()
  for (const t of tombs ?? []) {
    await deleteEvent(access, t.google_calendar_id || conn.calendar_id, t.google_event_id).catch(
      () => {},
    )
    await db.from('calendar_deletions').delete().eq('id', t.id)
    deletedGids.add(t.google_event_id)
    deleted++
  }

  // Google events this user EDITED in One Roof (the app bumps updated_at on
  // save; sync writes only touch synced_at). A 2 s margin skips rows whose
  // insert-default updated_at landed a few ms after synced_at. Google's reply
  // replaces the pre-push copy in rawItems so the PULL below doesn't revert it.
  const { data: editedPulled } = await db
    .from('calendar_events')
    .select('id, title, start_date, end_date, all_day, start_time, end_time, location, notes, google_event_id, google_calendar_id, synced_at, updated_at')
    .eq('household_id', conn.household_id)
    .eq('source', 'google')
    .eq('owner_email', conn.user_email)
    .not('google_event_id', 'is', null)
  let pushedEdits = 0
  let refusedEdits = 0
  for (const ev of editedPulled ?? []) {
    if (!ev.updated_at || (ev.synced_at && Date.parse(ev.updated_at) <= Date.parse(ev.synced_at) + 2000)) continue
    const body = mapToGoogle({ ...ev, recurrence: 'none' }, tz)
    const item = await patchPulled(access, ev.google_calendar_id || conn.calendar_id, ev.google_event_id, body)
    if (item) {
      const i = rawItems.findIndex((it) => it.id === item.id)
      if (i >= 0) rawItems[i] = item
      pushedEdits++
    } else {
      // Refused: mark synced so the PULL restores Google's version.
      refusedEdits++
    }
    await db.from('calendar_events').update({ synced_at: new Date().toISOString() }).eq('id', ev.id)
  }

  // ---- PULL: Google → One Roof -------------------------------------------
  // Skip our own pushed events (and their recurring instances) to avoid echo.
  const { data: ownPushed } = await db
    .from('calendar_events')
    .select('google_event_id')
    .eq('household_id', conn.household_id)
    .eq('source', 'oneroof')
    .not('google_event_id', 'is', null)
  const ownIds = new Set((ownPushed ?? []).map((r: any) => r.google_event_id))
  // Also skip anything we deleted this run — rawItems was fetched before the
  // delete, so without this the just-deleted event would re-import as "new".
  const mapped = rawItems
    .filter(
      (it) =>
        !ownIds.has(it.id) &&
        !deletedGids.has(it.id) &&
        !(
          it.recurringEventId &&
          (ownIds.has(it.recurringEventId) || deletedGids.has(it.recurringEventId))
        ),
    )
    .map((it) => mapFromGoogle(it, tz))
  const pulledIds = new Set(mapped.map((m) => m.google_event_id))

  const { data: existing } = await db
    .from('calendar_events')
    .select('id, google_event_id, title, start_date, end_date, all_day, start_time, end_time, location, notes, attendees, organizer, meeting_url')
    .eq('household_id', conn.household_id)
    .eq('source', 'google')
    .eq('owner_email', conn.user_email)
  const byGid = new Map<string, any>((existing ?? []).map((r: any) => [r.google_event_id, r]))

  const now = new Date().toISOString()
  const inserts: any[] = []
  for (const m of mapped) {
    const cur = byGid.get(m.google_event_id)
    const row = {
      ...m,
      owner_email: conn.user_email,
      source: 'google',
      google_calendar_id: conn.calendar_id,
      synced_at: now,
      // Same instant as synced_at, so an imported row never looks "edited in
      // One Roof" to the push above (the column default would land later).
      updated_at: now,
    }
    if (!cur) inserts.push({ household_id: conn.household_id, ...row })
    else if (pullChanged(cur, m)) {
      const { error } = await db.from('calendar_events').update(row).eq('id', cur.id)
      if (error) throw new Error(`update: ${error.message}`)
    }
  }
  // supabase-js never throws — a rejected insert used to vanish, leaving the
  // connection "synced" with nothing imported. Surface it via last_error.
  if (inserts.length) {
    const { error } = await db.from('calendar_events').insert(inserts)
    if (error) throw new Error(`insert: ${error.message}`)
  }

  const stale = (existing ?? [])
    .filter(
      (r: any) => !pulledIds.has(r.google_event_id) && r.start_date >= winStart && r.start_date <= winEnd,
    )
    .map((r: any) => r.id)
  if (stale.length) await db.from('calendar_events').delete().in('id', stale)

  await db
    .from('google_calendar_connections')
    .update({ last_synced_at: now, last_error: null, time_zone: tz })
    .eq('user_email', conn.user_email)

  return {
    tz,
    deviceTz: !!deviceTz,
    pushed,
    pushedEdits,
    refusedEdits,
    deleted,
    pulled: mapped.length,
    inserted: inserts.length,
    pruned: stale.length,
  }
}

export default async function handler(req: any, res: any) {
  // Both real callers are covered: the app's "Sync now" button POSTs
  // (src/lib/googleCalendar.ts + mobile/src/lib/googleCalendar.ts → authedPost),
  // and Vercel Cron issues a GET. Everything else is rejected.
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const url = process.env.VITE_SUPABASE_URL
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  if (!url || !serviceKey) return res.status(500).json({ error: 'Not configured (missing Supabase env).' })
  if (!clientId || !clientSecret) {
    return res.status(500).json({ error: 'Google sync not configured (missing GOOGLE_CLIENT_ID/SECRET).' })
  }

  const db = createClient(url, serviceKey, { auth: { persistSession: false } })
  const authHeader = String(req.headers.authorization ?? '')
  const cronSecret = process.env.CRON_SECRET

  let connections: Conn[] = []
  // Only a signed-in call comes from a device; the cron never sends one.
  let deviceTz: string | null = null
  // Unset secret still means "not the cron caller"; the compare is constant-time.
  if (cronSecret && secretEquals(authHeader, `Bearer ${cronSecret}`)) {
    const { data } = await db.from('google_calendar_connections').select('*')
    connections = (data ?? []) as Conn[]
  } else {
    const jwt = authHeader.replace(/^Bearer /, '')
    if (!anonKey || !jwt) return res.status(401).json({ error: 'Unauthorized' })
    const userRes = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${jwt}` },
    })
    if (!userRes.ok) return res.status(401).json({ error: 'Unauthorized' })
    const email = (await userRes.json())?.email
    if (!email) return res.status(401).json({ error: 'Unauthorized' })
    deviceTz = validTz(req.body?.time_zone)
    const { data } = await db.from('google_calendar_connections').select('*').eq('user_email', email)
    connections = (data ?? []) as Conn[]
  }

  // Google Calendar sync is a One Roof Plus feature. Enforce it server-side so a
  // household whose subscription has lapsed stops syncing regardless of a stale
  // client — `household_is_plus` guards on the subscription's `expires_at`, so a
  // cancelled/expired plan auto-downgrades here without needing to disconnect.
  const plusByHousehold = new Map<string, boolean>()
  async function householdIsPlus(hid: string): Promise<boolean> {
    if (plusByHousehold.has(hid)) return plusByHousehold.get(hid)!
    const { data } = await db.rpc('household_is_plus', { p_household: hid })
    const plus = data === true
    plusByHousehold.set(hid, plus)
    return plus
  }

  const results: any[] = []
  for (const conn of connections) {
    try {
      if (!(await householdIsPlus(conn.household_id))) {
        // Record it, or the app shows a healthy connection that never syncs.
        await db
          .from('google_calendar_connections')
          .update({ last_error: 'NOT_PLUS' })
          .eq('user_email', conn.user_email)
        results.push({ user: conn.user_email, skipped: 'not_plus' })
        continue
      }
      // The cron has no device zone. Without a stored one it would fall back
      // to the Google calendar's zone (often UTC) and then SAVE it — the 4 PM →
      // 11 AM bug. Wait for the member's phone to sync once and store its zone.
      if (!deviceTz && !validTz(conn.time_zone)) {
        results.push({ user: conn.user_email, skipped: 'no_tz' })
        continue
      }
      results.push({
        user: conn.user_email,
        ...(await syncConnection(db, conn, clientId, clientSecret, deviceTz)),
      })
    } catch (e: any) {
      await db
        .from('google_calendar_connections')
        .update({ last_error: String(e?.message ?? e).slice(0, 500) })
        .eq('user_email', conn.user_email)
      results.push({ user: conn.user_email, error: String(e?.message ?? e).slice(0, 200) })
    }
  }
  // Counts only (no emails) so a "nothing showed up" report can be read from
  // the Vercel runtime logs.
  console.log('gcal-sync', JSON.stringify(results.map((r) => ({ ...r, user: undefined }))))
  return res.status(200).json({ ok: true, synced: results.length, results })
}
