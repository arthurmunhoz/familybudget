# Google OAuth verification — Google Calendar (calendar.events)

Why: the consent screen shows "Google hasn't verified this app" because One Roof
requests the **sensitive** scope `https://www.googleapis.com/auth/calendar.events`.
Unverified apps also have a 100-user cap. `calendar.events` is sensitive, not
restricted → no paid security assessment (CASA) needed.

Where: Google Cloud Console → the One Roof project → Google Auth Platform
(old: APIs & Services → OAuth consent screen) → Branding / Data access /
Verification centre → "Prepare for verification".

## 1. Branding (must match exactly)

| Field | Value |
|---|---|
| App name | One Roof |
| User support email | one.roof.family.organizer@gmail.com |
| App logo | `public/roof-icon-512.png` (120×120 PNG is fine — export one) |
| Application home page | https://getoneroof.app/ |
| Privacy policy | https://getoneroof.app/privacy.html |
| Terms of service | (optional — leave empty) |
| Authorized domains | getoneroof.app (and supabase.co if listed for the redirect) |
| Developer contact | Arthurmunhoz@hotmail.com |

Checks before submitting:
- getoneroof.app must be **verified in Search Console by the same Google account
  that owns the Cloud project** (or add that account as an owner in GSC).
- The home page links to the privacy policy (footer — already true) and says
  what the app does (already true).
- The privacy policy has the "Google Calendar (optional)" section + Limited Use
  sentence (added 2026-11-24).
- Scopes listed in "Data access" = only what the app asks for:
  `openid`, `email`, `profile` (non-sensitive) + `.../auth/calendar.events`.
  Remove anything else listed there (extra scopes = rejection).

## 2. Scope justification (paste into "How will the scopes be used?")

> One Roof is a family organizer app (iOS, Android) with a shared household
> calendar. Users can optionally tap "Connect Google Calendar" to keep their
> family calendar and their own Google Calendar in two-way sync.
>
> We request https://www.googleapis.com/auth/calendar.events because the sync
> needs both to READ and to WRITE events:
> - Read: events from the user's connected Google calendar (30 days back to 180
>   days ahead) are shown in the household's One Roof calendar, in that user's
>   color, so the rest of the family can see them.
> - Write: events the user creates in One Roof are created in their Google
>   Calendar, and later edits and deletions are applied there too.
>
> A read-only scope (calendar.events.readonly) would not allow the write half of
> the sync. We do not need calendar.readonly or the full calendar scope: we never
> create, delete or share calendars or change calendar settings — only events.
>
> Tokens are stored server-side only (never readable by the client or other
> users). Data is used solely for this sync, never for ads or AI/model
> training, never sold or shared. Users can disconnect in the app (which deletes
> the tokens and imported events) or revoke at myaccount.google.com/permissions.
> Our use complies with the Google API Services User Data Policy, including
> Limited Use.

## 3. Demo video (YouTube, Unlisted, ~1–2 min, English UI)

Google's checklist for the video: show the **OAuth consent screen in English**,
the **app name**, the **client ID visible in the browser URL**, and **how every
requested sensitive scope is used** in the app.

Recording plan:

**Part A — consent screen with client ID (desktop browser, ~20 s).**
The iOS sheet hides the URL, so show it once on a computer:
1. Screen-record a desktop Chrome window (QuickTime → New Screen Recording).
2. Open the old web calendar at https://getoneroof.app (signed in) → Calendar →
   Connect Google Calendar. (Or paste the authorize URL the app opens.)
3. On accounts.google.com, **click the address bar and scroll through the URL**
   so `client_id=…apps.googleusercontent.com` and
   `scope=…calendar.events` are readable. Pause 3 s.
4. Pick the account → the consent screen shows "One Roof wants access…" →
   tick "View and edit events on all your calendars" → Continue.

**Part B — the scope in use (iPhone screen recording, ~60 s).**
1. Open One Roof → Calendar → tap the Google button (top right) → shows
   "Connected as …" and "Syncs both ways with Google".
2. **Read:** open Google Calendar app, show an event (e.g. "Dentist — Sam" on
   Thursday) → back to One Roof → Sync now → the same event appears in the
   family calendar in your color.
3. **Write:** in One Roof create "Soccer practice" (Saturday 10:00) → Sync now →
   open Google Calendar → the event is there. Edit its time in One Roof → sync →
   time updated in Google. Delete it → sync → gone from Google.
4. **Disconnect:** Google button → Disconnect → imported events disappear.

Use a test Google account with a few dummy events (no real personal data on
screen). Join A + B in iMovie, add short captions ("Read: Google → One Roof",
"Write: One Roof → Google", "Disconnect"), upload to YouTube as **Unlisted**,
paste the link in the form.

## 4. After submitting

- Google replies by email to the developer contact (Arthurmunhoz@hotmail.com),
  usually within 3–5 business days, sometimes asking for fixes. Reply in the
  same thread.
- Until approved, users can still connect via Advanced → "Go to One Roof
  (unsafe)" (max 100 users).
