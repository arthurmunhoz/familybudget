// Whereabouts — the live family map. Owns the member-location data + a single
// Realtime subscription, renders a Mapbox map with a pin per sharing member and
// a bottom sheet of member cards scrolled HORIZONTALLY (so the sheet's height is
// constant regardless of household size).
//
// Tapping a card or a pin EXPANDS that member's card in place (ETA-first detail,
// no sheet over the map) and frames them on the map, so what you're reading
// about stays visible behind the roster. Tapping again collapses it. YOUR OWN
// card is the exception: it never expands — it says whether you're SHARING
// (not where you are, which you know) and carries a settings button in its
// corner. That's also why there's no sharing button in the header.
// Native-only: the map (@rnmapbox/maps) and background location need a dev build
// + EXPO_PUBLIC_MAPBOX_TOKEN — see mobile/WHEREABOUTS-SETUP.md.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import * as Localization from 'expo-localization'
import * as Location from 'expo-location'
import Mapbox, { Camera, FillLayer, LineLayer, MapView, MarkerView, ShapeSource } from '@rnmapbox/maps'
import {
  ChevronLeft,
  CircleHelp,
  MapPin,
  Crosshair,
  Layers,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react-native'

import { Txt } from '@/components/ui'
import { Toast, type ToastData } from '@/components/Toast'
import { useAuth } from '@/lib/auth'
import { useCachedQuery } from '@/hooks/useCachedQuery'
import { useI18n } from '@/hooks/useI18n'
import { supabase } from '@/lib/supabase'
import { channelName } from '@/lib/realtime'
import {
  captureAndUpload,
  fetchMemberLocations,
  fetchMyLocation,
  formatDistance,
  haversineMeters,
  isPaused,
  isSharingEnabled,
  isSharingLive,
  setUseImperial,
} from '@/lib/location'
import { fetchMyPlaceWatches, fetchPlaces, placeAt } from '@/lib/places'
import { syncGeofences } from '@/lib/placesTask'
import { usePlus } from '@/lib/plus'
import { requestLive } from '@/lib/liveLocation'
import { alertBreach, circlePolygon, fetchMyWatch, isOutside } from '@/lib/safetyRadius'
import type { MemberLocation, Place, PlaceWatch, Profile, SafetyWatch } from '@/lib/types'
import { useBottomGap } from '@/hooks/useBottomGap'
import { fonts, radius, sp, useTheme } from '@/theme/theme'
import {
  BatteryChip,
  buildMemberColors,
  CARD_H,
  CARD_W,
  FLOAT_SHADOW,
  MemberAvatar,
  MemberCardShell,
  Pulse,
  ROSTER_BOTTOM_GAP,
  ROSTER_SHADOW_PAD,
  timeAgo,
  WatchingChip,
} from './locationUi'
import { MapModePicker } from './MapModePicker'
import { resolveStyleURL, useStoredMapMode } from './mapMode'
import { GlidingMarker } from './GlidingMarker'
import { MemberDetailCard } from './MemberDetailCard'
import { NavPicker } from './NavPicker'
import { NudgePicker } from './NudgePicker'
import { PlacesSheet } from './PlacesSheet'
import { SafetyRadiusSheet } from './SafetyRadiusSheet'
import { SharingControls } from './SharingControls'
import { WhereaboutsIntro } from './WhereaboutsIntro'
import { FEATURE, ON_CARD } from './onCard'
import { useWhereaboutsIntro } from './introSeen'

const MAPBOX_TOKEN = process.env.EXPO_PUBLIC_MAPBOX_TOKEN ?? ''
// Optional custom Mapbox Studio styles (e.g. a Warm Hearth theme). If only the
// light URL is set it's used for BOTH themes; set the _DARK one too for a proper
// Dusk map. Falls back to Mapbox's standard light/dark styles when unset.
const MAPBOX_STYLE_URL = process.env.EXPO_PUBLIC_MAPBOX_STYLE_URL ?? ''
const MAPBOX_STYLE_URL_DARK = process.env.EXPO_PUBLIC_MAPBOX_STYLE_URL_DARK ?? ''
// One-time SDK auth. Safe no-op when the token is unset (the map just won't load
// and we show a setup hint instead).
if (MAPBOX_TOKEN) {
  Mapbox.setAccessToken(MAPBOX_TOKEN).catch(() => {})
}

/** Stable empty fallbacks. As inline `= []` / `= {}` defaults these were rebuilt
 *  every render while the query was still undefined, so effects keyed on them
 *  re-fired each time — `[places]` re-ran syncGeofences (a Supabase round-trip)
 *  on every render. Same defect that made Pet Care loop; harmless here only
 *  because none of these effects write state. */
const NO_LOCS: MemberLocation[] = []
const NO_PLACES: Place[] = []
const NO_PLACE_WATCHES: Record<string, PlaceWatch> = {}

const DRIVING_SPEED_MS = 3.5 // ~12.6 km/h — above walking pace → "Driving"
const INITIAL_ZOOM = 13 // frame the user + their neighborhood on first open (not too tight)
const FOCUS_ZOOM = 15 // closer, for when you've picked one person to look at

/** How much map the floating roster covers, bottom-up — what the camera padding,
 *  the breach banner's offset and the list padding are all derived from.
 *
 *  It is NOT a constant: the roster sits on the screen's bottom edge, so it also
 *  spans whatever system bar is down there, and that's a per-user setting on
 *  Android (3-button navigation ~48dp, gesture pill ~16–24, hidden 0). Hence
 *  `gap` — see hooks/useBottomGap. (The Mapbox/OSM credits used to be derived
 *  from this too, back when they sat above the roster; they live in the top-left
 *  now, so the roster can no longer cover them at all.) */
const rosterHeightFor = (gap: number) => CARD_H + ROSTER_SHADOW_PAD * 2 + gap
/** Frame a place with room around its circle rather than flush to the edges. */
const PLACE_FRAME_MARGIN = 1.7

/** Opening framing (2026-11): you plus whoever is within this distance of you.
 *  Someone far away (at work across the state, travelling) is left out so the
 *  map doesn't zoom out to a whole region and lose you in it. */
const NEARBY_FRAME_M = 30_000
/** The tightest the opening frame gets — a box this many metres across. One
 *  person alone, or two people in the same house, would otherwise zoom to
 *  street-furniture level. */
const MIN_FRAME_SPAN_M = 450

/** Member profiles' photo + phone, keyed by email (for pins + the Call button). */
async function fetchMemberMeta(): Promise<{
  avatars: Record<string, string | null>
  phones: Record<string, string>
}> {
  const { data } = await supabase.from('member_profiles').select('email, avatar_path, phone')
  const avatars: Record<string, string | null> = {}
  const phones: Record<string, string> = {}
  for (const r of (data ?? []) as { email: string; avatar_path: string | null; phone: string | null }[]) {
    avatars[r.email] = r.avatar_path
    if (r.phone) phones[r.email] = r.phone
  }
  return { avatars, phones }
}

/** Square header action. Every one of these looks IDENTICAL — same fill, same
 *  glyph weight — because a button that only some features can "light up" makes
 *  the others read as disabled (Places has no active state at all, and next to a
 *  filled Safety Radius it looked switched off). Activity is shown by pulsing
 *  the GLYPH instead, which reads as "running now" without restyling the button.
 *  Glyphs use c.text, not c.textMuted: over the translucent glass surface in
 *  Dusk, muted was too faint to look enabled. */
function HeaderButton({
  icon,
  label,
  tint,
  active,
  badge,
  onPress,
}: {
  /** Rendered with the resolved foreground colour. */
  icon: (color: string) => React.ReactNode
  label: string
  /** The feature's own colour (its icon and a soft fill). */
  tint: string
  /** The thing this opens is running right now → pulse the glyph. */
  active?: boolean
  /** Plus sparkle for a gated feature. */
  badge?: boolean
  onPress: () => void
}) {
  const { c, dark } = useTheme()
  const glyph = icon(tint)
  // A NAMED chip, not a bare glyph (owner, 2026-11): a shield and a building
  // on their own didn't tell anyone that Places and the Safety radius exist.
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active }}
      style={({ pressed }) => [
        {
          // Two features, two equal halves of the row (owner, 2026-11): the
          // whole width is the target, not a chip sized to its label.
          flex: 1,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          height: 46,
          paddingHorizontal: 12,
          borderRadius: 16,
          backgroundColor: tint + (dark ? '2E' : '1A'),
          borderWidth: active ? 1.5 : 0,
          borderColor: tint,
        },
        pressed && { opacity: 0.7 },
      ]}
    >
      {active ? <Pulse>{glyph}</Pulse> : glyph}
      <Txt style={{ fontFamily: fonts.semibold, fontSize: 15, color: c.text, flexShrink: 1 }} numberOfLines={1}>
        {label}
      </Txt>
      {badge ? <Sparkles size={12} color={tint} /> : null}
    </Pressable>
  )
}

/** One member as a fixed-size card in the horizontal roster. Fixed height keeps
 *  the sheet exactly as tall for a household of 2 as for one of 10 — and as tall
 *  expanded as collapsed (see CARD_H). */
function MemberCard({
  name,
  avatarPath,
  color,
  status,
  battery,
  watched,
  onPress,
  onSettings,
  sharing,
}: {
  name: string
  avatarPath?: string | null
  color: string
  status: string
  battery: number | null
  /** In my active Safety Radius watch list. */
  watched: boolean
  onPress: () => void
  /** Present only on YOUR card — swaps the location line for your sharing STATE
   *  and puts a settings button in the corner. */
  onSettings?: () => void
  /** Your own sharing state, shown in place of the location line. */
  sharing?: 'on' | 'paused' | 'off'
}) {
  const { t } = useI18n()
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      // No selected-state border: on first load nothing should look "picked".
      style={({ pressed }) => [pressed && { opacity: 0.85 }]}
    >
      {/* A gradient card in the member's colour — the same colour as their pin,
          so a card and a pin read as one person (owner, 2026-11: the plain
          cards looked like a settings list on top of the map). */}
      <MemberCardShell
        color={color}
        width={CARD_W}
        height={CARD_H}
        style={{ paddingVertical: sp.md, paddingHorizontal: sp.sm, alignItems: 'center', gap: 4 }}
      >
        <MemberAvatar name={name} avatarPath={avatarPath} color={color} size={48} ringColor={ON_CARD.ring} />
        <Txt
          style={{ fontFamily: fonts.display, fontSize: 16, lineHeight: 20, color: ON_CARD.text, marginTop: 2 }}
          numberOfLines={1}
        >
          {name}
        </Txt>
        {/* YOUR card says nothing about where you ARE — you already know. What
            you can't see without asking is whether you're sharing, so that's
            what it says, in the slot everyone else's location line uses. No
            battery: the phone already has one on screen. */}
        {onSettings ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                borderWidth: 1.5,
                borderColor: '#fff',
                backgroundColor: sharing === 'on' ? '#3DDC84' : sharing === 'paused' ? '#F2C14E' : 'transparent',
              }}
            />
            <Txt style={{ fontSize: 11.5, lineHeight: 15, color: ON_CARD.muted, flexShrink: 1, textAlign: 'center' }} numberOfLines={2}>
              {t(
                sharing === 'on'
                  ? 'location.status.sharing'
                  : sharing === 'paused'
                    ? 'location.status.paused'
                    : 'location.status.off',
              )}
            </Txt>
          </View>
        ) : (
          <Txt style={{ fontSize: 11.5, lineHeight: 15, color: ON_CARD.muted, textAlign: 'center' }} numberOfLines={2}>
            {status}
          </Txt>
        )}
        <View style={{ marginTop: 'auto', alignItems: 'center', gap: 6, alignSelf: 'stretch' }}>
          {watched ? <WatchingChip light /> : null}
          {onSettings ? (
            // Nested Pressable, so it takes its own tap without also firing the
            // card underneath (which frames you on the map).
            <Pressable
              onPress={onSettings}
              accessibilityRole="button"
              accessibilityLabel={t('location.card.manage')}
              style={({ pressed }) => [
                {
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  alignSelf: 'stretch',
                  backgroundColor: ON_CARD.soft,
                  borderRadius: radius.pill,
                  paddingVertical: 7,
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Settings2 size={13} color={ON_CARD.text} />
              <Txt style={{ fontFamily: fonts.semibold, fontSize: 11.5, color: ON_CARD.text }} numberOfLines={1}>
                {t('location.card.sharing')}
              </Txt>
            </Pressable>
          ) : battery != null ? (
            <BatteryChip level={battery} light />
          ) : null}
        </View>
      </MemberCardShell>
    </Pressable>
  )
}

export default function Whereabouts() {
  const { c, dark } = useTheme()
  const { t } = useI18n()
  const { profile, profiles } = useAuth()
  const { isFree } = usePlus()
  const myEmail = profile?.email ?? null

  // The roster floats on the screen's bottom edge, so its gap has to clear the
  // system bar — otherwise Android's navigation bar covers the bottom of every
  // member card, including your own (the way into the sharing controls).
  const rosterGap = useBottomGap(ROSTER_BOTTOM_GAP)
  const rosterHeight = rosterHeightFor(rosterGap)

  const cameraRef = useRef<Camera>(null)
  const rosterRef = useRef<ScrollViewInstance>(null)
  /** A selection is waiting to be scrolled into view (see onExpandedLayout).
   *  A ref, not state, so it can't cause a render or fight a manual scroll. */
  const focusPending = useRef(false)
  const centeredOnce = useRef(false)
  const [meta, setMeta] = useState<{ avatars: Record<string, string | null>; phones: Record<string, string> }>({
    avatars: {},
    phones: {},
  })
  /** Email of the member whose roster card is expanded (null = all collapsed). */
  const [selected, setSelected] = useState<string | null>(null)
  /** Member we're picking a nudge for. */
  const [nudgeFor, setNudgeFor] = useState<Profile | null>(null)
  /** Member we're picking a map app for, with the destination captured at tap
   *  time so a live position update can't move it mid-choice. */
  const [navFor, setNavFor] = useState<{ profile: Profile; to: { lat: number; lng: number } } | null>(
    null,
  )
  /** Safety-radius crossings showing above the roster until dismissed — both
   *  directions, so `kind` decides whether it reads as an alarm or an all-clear. */
  const [breaches, setBreaches] = useState<
    { email: string; kind: 'left' | 'entered'; title: string; dist: string }[]
  >([])
  const [sharingOpen, setSharingOpen] = useState(false)
  const { mode: mapMode, choose: setMapMode, ready: mapModeReady } = useStoredMapMode()
  const [mapModeOpen, setMapModeOpen] = useState(false)
  /** Bumped each time a map style finishes loading, to re-key our own sources. */
  const [styleEpoch, setStyleEpoch] = useState(0)
  const [placesOpen, setPlacesOpen] = useState(false)
  const intro = useWhereaboutsIntro()
  const [safetyOpen, setSafetyOpen] = useState(false)
  // Arriving from the Hub's safety banner (?safety=1) opens the sheet straight
  // away, so managing/stopping a running watch is one tap from the home screen.
  const { safety: safetyParam } = useLocalSearchParams<{ safety?: string }>()
  const safetyParamHandled = useRef(false)
  useEffect(() => {
    if (safetyParam === '1' && !safetyParamHandled.current) {
      safetyParamHandled.current = true
      setSafetyOpen(true)
    }
  }, [safetyParam])
  const [toast, setToast] = useState<ToastData | null>(null)

  // Where to frame the map on first load. Prefer MY position — even when I'm not
  // sharing — so it opens on me rather than on whoever happens to be live. Only
  // read the device position if permission is ALREADY granted (opening the map
  // must never trigger a prompt), and it's used for framing only, never uploaded.
  const [deviceCenter, setDeviceCenter] = useState<{ lat: number; lng: number } | null>(null)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const perm = await Location.getForegroundPermissionsAsync()
        if (!perm.granted) return
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
        if (active) setDeviceCenter({ lat: pos.coords.latitude, lng: pos.coords.longitude })
      } catch {
        /* no fix — fall back to a live member, else the wide view */
      }
    })()
    return () => {
      active = false
    }
  }, [])

  const { data: locs = NO_LOCS, revalidate } = useCachedQuery<MemberLocation[]>(
    'location:members',
    fetchMemberLocations,
  )
  const { data: places = NO_PLACES, revalidate: reloadPlaces } = useCachedQuery<Place[]>(
    'location:places',
    fetchPlaces,
  )

  // Which places I subscribe to — a geofence is only worth drawing if it's
  // actually watching for me. Someone else's subscription isn't my boundary.
  const { data: placeWatches = NO_PLACE_WATCHES, revalidate: reloadPlaceWatches } = useCachedQuery<
    Record<string, PlaceWatch>
  >('location:placeWatches', fetchMyPlaceWatches)

  const { data: watch = null, revalidate: reloadWatch } = useCachedQuery<SafetyWatch | null>(
    'location:watch',
    fetchMyWatch,
  )

  // A watch ends on a WALL CLOCK. fetchMyWatch filters expired rows, but only
  // when something refetches — so a watch that lapsed while the map sat open
  // kept its circle drawn, the header pulsing, cards reading "Watching" and
  // live mode being requested every 20s. Tick while one is running so every
  // consumer drops it the moment it's over, whether it ended on its own or was
  // stopped. Everything below uses `activeWatch`, never the raw row.
  const [nowTs, setNowTs] = useState(() => Date.now())
  useEffect(() => {
    if (!watch) return
    const id = setInterval(() => setNowTs(Date.now()), 15_000)
    return () => clearInterval(id)
  }, [watch])
  const activeWatch = watch && new Date(watch.expires_at).getTime() > nowTs ? watch : null
  // Once it has lapsed, clear the cached row too so it doesn't linger in state.
  useEffect(() => {
    if (watch && !activeWatch) void reloadWatch()
  }, [watch, activeWatch, reloadWatch])

  // Keep the OS geofence registration in step with the saved places (and with
  // whether I'm sharing at all — syncGeofences tears them down if I'm not).
  useEffect(() => {
    void syncGeofences()
  }, [places])

  // While a safety watch runs, keep the watched members in live mode so their
  // positions are fresh enough for a boundary alert to mean something.
  useEffect(() => {
    if (!activeWatch?.watched.length) return
    const ping = () => {
      for (const email of activeWatch.watched) void requestLive(email)
    }
    ping()
    const id = setInterval(ping, 20_000)
    return () => clearInterval(id)
  }, [activeWatch])

  // Miles vs km follows the device's measurement system.
  useEffect(() => {
    const system = Localization.getLocales()[0]?.measurementSystem
    setUseImperial(system === 'us' || system === 'uk')
  }, [])

  // On open: only refresh my own dot if I've actually opted into sharing —
  // opening the map must never silently start sharing (off by default). A brand
  // new user has no row → nothing captured, no permission prompt. Others still show.
  useEffect(() => {
    void (async () => {
      const mine = await fetchMyLocation()
      if (isSharingEnabled(mine)) {
        await captureAndUpload().catch(() => {})
        await revalidate()
      }
    })()
    void fetchMemberMeta().then(setMeta)
  }, [revalidate])

  // Live updates: one channel, debounced revalidate (mirrors the Nudges screen).
  const loadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const channel = supabase
      .channel(channelName('member_locations_changes'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'member_locations' }, () => {
        if (loadTimer.current) clearTimeout(loadTimer.current)
        loadTimer.current = setTimeout(() => void revalidate(), 250)
      })
      .subscribe()
    return () => {
      void supabase.removeChannel(channel)
      if (loadTimer.current) clearTimeout(loadTimer.current)
    }
  }, [revalidate])

  /** MY row, overridden until the refetch catches up. Toggling sharing writes to
   *  the server and then revalidates, and the card over the map used to sit on
   *  the old value for the whole round-trip — so turning sharing on left "Not
   *  sharing" on screen. SharingControls reports what it just wrote and this
   *  applies it on the same tap. */
  const [myOverride, setMyOverride] = useState<Partial<MemberLocation> | null>(null)

  const locByEmail = useMemo(() => {
    const m = new Map<string, MemberLocation>()
    for (const l of locs) m.set(l.user_email, l)
    if (myOverride && myEmail) {
      const mine = m.get(myEmail)
      // Only patch a row that exists — inventing one would render a member card
      // for someone the roster query hasn't returned.
      if (mine) m.set(myEmail, { ...mine, ...myOverride })
    }
    return m
  }, [locs, myOverride, myEmail])

  const colors = useMemo(() => buildMemberColors(profiles.map((p) => p.email)), [profiles])
  const nameFor = useCallback(
    (email: string) =>
      email === myEmail
        ? t('location.you')
        : (profiles.find((p) => p.email === email)?.display_name ?? email.split('@')[0]),
    [myEmail, profiles, t],
  )

  // Safety Radius breach detection — lives here because this screen already has
  // the live member_locations feed. Alerts once per crossing: a member must come
  // back inside before they can trigger another alert (no re-alert spam).
  const breachedRef = useRef<Set<string>>(new Set())
  // The FIRST time a watch sees a given member is not a crossing — it's just
  // finding out where they already are. Without this, every visit to this
  // screen re-fired the notification for anyone standing outside, because the
  // remembered state starts empty on mount. Their situation still gets a
  // banner; what it doesn't get is another alert saying they just left.
  const seenRef = useRef<Set<string>>(new Set())
  const watchRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activeWatch) {
      breachedRef.current = new Set()
      seenRef.current = new Set()
      watchRef.current = null
      return
    }
    // A NEW watch (not an edit to the running one) starts over.
    if (watchRef.current !== activeWatch.created_at) {
      watchRef.current = activeWatch.created_at
      breachedRef.current = new Set()
      seenRef.current = new Set()
    }
    const centre = { lat: activeWatch.center_lat, lng: activeWatch.center_lng }
    for (const email of activeWatch.watched) {
      const loc = locByEmail.get(email)
      if (!isSharingLive(loc)) continue
      const out = isOutside(activeWatch, { lat: loc.lat, lng: loc.lng })
      const was = breachedRef.current.has(email)
      // Per member, not per watch: fixes land one at a time, so someone whose
      // location only arrives a minute in is still being seen for the first
      // time, however long the watch has been running.
      const first = !seenRef.current.has(email)
      seenRef.current.add(email)
      if (!first && out === was) continue // no crossing since we last looked

      if (out) breachedRef.current.add(email)
      else breachedRef.current.delete(email)
      if (first && !out) continue // inside, as expected — nothing to say

      // BOTH directions are announced. Leaving is the alarming one, but coming
      // back is the answer to it — being told someone left and never told they
      // returned is the worse half of the story.
      const kind = out ? 'left' : 'entered'
      const title = out
        ? t('location.safety.breach', { name: nameFor(email) })
        : t('location.safety.entered', { name: nameFor(email) })
      const dist = formatDistance(haversineMeters(centre, { lat: loc.lat, lng: loc.lng }))
      // A notification is for something that just HAPPENED. Already being
      // outside when the watch first looks is a state, and the banner is the
      // right way to say it — it's on screen, and it doesn't buzz the phone.
      if (!first) void alertBreach(title, t('location.safety.breachBody', { dist }))
      // These STAY on screen until dismissed — a toast that faded after three
      // seconds was the one alert in this app you couldn't afford to miss. One
      // row per member, replaced on each crossing: "left" is stale the moment
      // they're back, and stacking both would say two contradictory things.
      setBreaches((prev) => [
        ...prev.filter((b) => b.email !== email),
        { email, kind, title, dist },
      ])
    }
  }, [activeWatch, locByEmail, nameFor, t])

  const myLoc = myEmail ? locByEmail.get(myEmail) : undefined
  const myLive = isSharingLive(myLoc) ? myLoc : null

  // Members with a plottable fix (for the map + recenter bounds).
  const livePins = useMemo(
    () =>
      profiles
        .map((p) => ({ p, loc: locByEmail.get(p.email) }))
        .filter((x): x is { p: Profile; loc: MemberLocation & { lat: number; lng: number } } =>
          isSharingLive(x.loc),
        ),
    [profiles, locByEmail],
  )

  // Center once on the first data we get (me if available, else anyone live).
  const initialCenter = useMemo<[number, number]>(() => {
    if (myLive) return [myLive.lng, myLive.lat]
    if (deviceCenter) return [deviceCenter.lng, deviceCenter.lat]
    if (livePins[0]) return [livePins[0].loc.lng, livePins[0].loc.lat]
    return [-98.5, 39.5] // continental US fallback until a fix arrives
  }, [myLive, deviceCenter, livePins])

  /** Frame a set of points with the roster cleared at the bottom, never
   *  tighter than MIN_FRAME_SPAN_M across. */
  const framePoints = useCallback(
    (pts: { lat: number; lng: number }[], animationDuration: number) => {
      const camera = cameraRef.current
      if (!camera || !pts.length) return
      let minLat = pts[0].lat
      let maxLat = pts[0].lat
      let minLng = pts[0].lng
      let maxLng = pts[0].lng
      for (const q of pts) {
        minLat = Math.min(minLat, q.lat)
        maxLat = Math.max(maxLat, q.lat)
        minLng = Math.min(minLng, q.lng)
        maxLng = Math.max(maxLng, q.lng)
      }
      const midLat = (minLat + maxLat) / 2
      const midLng = (minLng + maxLng) / 2
      const cosLat = Math.max(0.01, Math.cos((midLat * Math.PI) / 180))
      const halfLat = Math.max((maxLat - minLat) / 2, MIN_FRAME_SPAN_M / 2 / 111_320)
      const halfLng = Math.max((maxLng - minLng) / 2, MIN_FRAME_SPAN_M / 2 / (111_320 * cosLat))
      camera.setCamera({
        bounds: { ne: [midLng + halfLng, midLat + halfLat], sw: [midLng - halfLng, midLat - halfLat] },
        padding: {
          paddingTop: 80,
          paddingLeft: sp.xl * 2,
          paddingRight: sp.xl * 2,
          // Clear the floating roster, or the people land behind the cards.
          // + room for a place label hanging under a pin near the bottom.
          paddingBottom: rosterHeight + sp.xl + 40,
        },
        animationDuration,
      })
    },
    [rosterHeight],
  )

  // On first load, frame YOU plus the family members near you (NEARBY_FRAME_M),
  // close enough that your own pin is unmistakable — it used to open at a fixed
  // neighbourhood zoom where a "Home" place label sat on top of you. Runs once,
  // so it never fights the user's own panning afterward.
  useEffect(() => {
    if (centeredOnce.current) return
    const focus = myLive ?? deviceCenter ?? livePins[0]?.loc
    if (!focus) return
    // Claim the one shot only once there's actually a camera to aim. The map
    // mounts a beat after this screen (it waits for the stored style), and
    // marking it done against a null ref would spend the single centring pass
    // on nothing — leaving the map parked on the fallback view.
    if (!cameraRef.current) return
    centeredOnce.current = true
    const anchor = { lat: focus.lat, lng: focus.lng }
    const near = livePins
      .map((x) => ({ lat: x.loc.lat, lng: x.loc.lng }))
      .filter((q) => haversineMeters(anchor, q) <= NEARBY_FRAME_M)
    framePoints([anchor, ...near], 0)
  }, [myLive, deviceCenter, livePins, framePoints])

  /** Frame a saved place, fitting its RADIUS rather than picking a zoom: a 100 m
   *  Home and a 2 km "the lake" want very different ones, and guessing gets one
   *  of them wrong. Closes the Places sheet, since the map is what you asked to
   *  look at. */
  const showPlaceOnMap = useCallback((place: Place) => {
    setPlacesOpen(false)
    // Degrees per metre; longitude converges toward the poles, hence the cos.
    const latSpan = (place.radius_m / 111_320) * PLACE_FRAME_MARGIN
    // Floor the cosine: it heads to 0 at the poles, which would turn the
    // longitude span into a near-infinite one and zoom out to the whole globe.
    const cosLat = Math.max(0.01, Math.cos((place.lat * Math.PI) / 180))
    const lngSpan = (place.radius_m / (111_320 * cosLat)) * PLACE_FRAME_MARGIN
    cameraRef.current?.setCamera({
      bounds: {
        ne: [place.lng + lngSpan, place.lat + latSpan],
        sw: [place.lng - lngSpan, place.lat - latSpan],
      },
      padding: {
        paddingTop: sp.xl,
        paddingLeft: sp.xl,
        paddingRight: sp.xl,
        // Clear the floating roster, or the place lands behind it.
        paddingBottom: rosterHeight + sp.md,
      },
      animationDuration: 600,
    })
  }, [rosterHeight])

  const recenter = useCallback(() => {
    // Everyone sharing, however far — the button is the explicit "show me
    // all of us"; the opening frame is the one that stays local.
    framePoints(
      livePins.map((x) => ({ lat: x.loc.lat, lng: x.loc.lng })),
      600,
    )
  }, [livePins, framePoints])

  // Sheet ordering: me first, then live members, then paused/off.
  const rows = useMemo(() => {
    const order = (email: string): number => {
      if (email === myEmail) return 0
      const l = locByEmail.get(email)
      if (isSharingLive(l)) return 1
      if (isPaused(l)) return 2
      return 3
    }
    return [...profiles].sort((a, b) => order(a.email) - order(b.email) || a.email.localeCompare(b.email))
  }, [profiles, locByEmail, myEmail])

  /** Tap a card or a pin: expand that member in place (tapping the open one
   *  closes it), frame them on the map, and bring their card into view.
   *
   *  YOUR OWN card is framed but never expanded. Everything the expanded version
   *  offered you — your battery, the way into sharing — now lives on the compact
   *  card, so opening it would just show the same two things again. */
  /** Keep the camera on the member whose card is open.
   *
   *  `select` framed them once, at the moment of the tap, and then let them
   *  drive out of shot — watching someone on the move meant chasing them by
   *  hand. This re-centres on every position they report (Realtime pushes those
   *  as they land), holding whatever zoom the watcher has chosen rather than
   *  snapping back to FOCUS_ZOOM.
   *
   *  Panning the map hands control back: following a moving dot is only
   *  helpful while you want it, and yanking the view out from under someone
   *  who is looking somewhere else is worse than not following at all. Tapping
   *  the card again re-arms it. */
  const followRef = useRef(false)

  useEffect(() => {
    if (!selected || !followRef.current) return
    const loc = locByEmail.get(selected)
    if (!isSharingLive(loc)) return
    cameraRef.current?.setCamera({
      centerCoordinate: [loc.lng, loc.lat],
      animationDuration: 700,
      // Same offset as `select`: the roster sits over the bottom of the map.
      padding: { paddingTop: 0, paddingLeft: 0, paddingRight: 0, paddingBottom: rosterHeight },
    })
  }, [selected, locByEmail, rosterHeight])

  const select = useCallback(
    (email: string) => {
      const isMine = email === myEmail
      const collapsing = !isMine && selected === email
      setSelected(isMine ? null : collapsing ? null : email)
      // Picking someone (re)arms following; collapsing the card releases the
      // camera back to you.
      followRef.current = !collapsing && !isMine
      if (collapsing) return

      const loc = locByEmail.get(email)
      if (isSharingLive(loc)) {
        cameraRef.current?.setCamera({
          centerCoordinate: [loc.lng, loc.lat],
          zoomLevel: FOCUS_ZOOM,
          animationDuration: 600,
          // Push the centre up by the sheet's height, or we'd politely frame
          // them behind the very card you just opened.
          padding: {
            paddingTop: 0,
            paddingLeft: 0,
            paddingRight: 0,
            paddingBottom: rosterHeight,
          },
        })
      }

      // Bring their card fully into view. NOT done here: at this point the card
      // is still 138pt wide and the content is still the old width, so any
      // offset we computed would be stale — and near the end of the roster the
      // scroll would be clamped short, leaving the expanded card cut off. Flag
      // it instead and let the card scroll itself once it has actually been laid
      // out at its final size (onExpandedLayout).
      if (!isMine) focusPending.current = true
    },
    [selected, locByEmail, myEmail, rosterHeight],
  )

  /** The expanded card reporting where it ended up. Scrolling to its real x is
   *  what makes "entirely visible" true regardless of where it sits. */
  const onExpandedLayout = useCallback((x: number) => {
    if (!focusPending.current) return
    focusPending.current = false
    // Left-align it with the roster's padding: the card is 300pt and every
    // supported screen is wider, so left-aligned == fully on screen.
    rosterRef.current?.scrollTo({ x: Math.max(0, x - sp.lg), animated: true })
  }, [])

  const statusLine = useCallback(
    (email: string): string => {
      const loc = locByEmail.get(email)
      const me = email === myEmail
      if (isSharingLive(loc)) {
        const ago = timeAgo(loc.updated_at, t)
        // Being at a saved place is the most useful thing we can say — "At Home"
        // beats "0.2 mi away", for your own card as much as anyone else's.
        const here = placeAt(places, { lat: loc.lat, lng: loc.lng })
        if (here) return `${t('location.atPlace', { place: here.name })} · ${ago}`
        const driving = loc.speed != null && loc.speed > DRIVING_SPEED_MS
        const dist =
          !me && myLive
            ? t('location.away', { dist: formatDistance(haversineMeters(myLive, loc)) })
            : t('location.status.sharing')
        const head = driving ? `${t('location.status.driving')} · ` : ''
        return me ? `${t('location.status.sharing')} · ${ago}` : `${head}${dist} · ${ago}`
      }
      if (isPaused(loc)) return t('location.status.paused')
      return t('location.status.off')
    },
    [locByEmail, myEmail, myLive, places, t],
  )

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top', 'left', 'right']}>
      {/* Home-style header: round back, big title, "?" for the intro; the
          features as NAMED chips under it (owner, 2026-11). */}
      <View style={{ paddingHorizontal: sp.lg, paddingTop: sp.xs, paddingBottom: sp.md, gap: sp.sm }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: sp.md }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('common.back')}
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            hitSlop={8}
            style={({ pressed }) => [styles.round, { backgroundColor: c.card, borderColor: c.border, opacity: pressed ? 0.7 : 1 }]}
          >
            <ChevronLeft size={22} color={c.text} />
          </Pressable>
          <Txt style={{ flex: 1, fontFamily: fonts.display, fontSize: 28, lineHeight: 33, color: c.text }} numberOfLines={1}>
            {t('app.location.name')}
          </Txt>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('location.intro.open')}
            onPress={intro.show}
            hitSlop={8}
            style={({ pressed }) => [styles.round, { backgroundColor: c.card, borderColor: c.border, opacity: pressed ? 0.7 : 1 }]}
          >
            <CircleHelp size={20} color={c.text} />
          </Pressable>
        </View>
        <View style={{ flexDirection: 'row', gap: sp.sm }}>
          {/* Safety radius — a Plus feature: the sparkle marks it. Free users open
              the sheet too — they get 30 minutes a day, so bouncing them straight
              to the paywall would sell a feature they already partly have. While a
              watch runs the chip is outlined and its glyph pulses. */}
          <HeaderButton
            label={t('location.safety.title')}
            tint={FEATURE.safety}
            active={!!activeWatch}
            badge={isFree}
            icon={(col) => <ShieldCheck size={19} color={col} />}
            onPress={() => setSafetyOpen(true)}
          />
          <HeaderButton
            label={t('location.places.title')}
            tint={FEATURE.places}
            icon={(col) => <MapPin size={19} color={col} />}
            onPress={() => setPlacesOpen(true)}
          />
        </View>
      </View>

      <View style={{ flex: 1 }}>
        {MAPBOX_TOKEN && mapModeReady ? (
          <MapView
            style={{ flex: 1 }}
            styleURL={resolveStyleURL(mapMode, dark, MAPBOX_STYLE_URL, MAPBOX_STYLE_URL_DARK)}
            // Switching style tears the old one down, and anything we added to
            // it goes with it. Bumping this on every style load re-keys our own
            // sources so they're re-added AFTERWARDS — without it the safety
            // circle can quietly vanish when you change map mode.
            onDidFinishLoadingStyle={() => setStyleEpoch((n) => n + 1)}
            // A drag/pinch means the watcher wants to look somewhere specific —
            // stop re-centring on the followed member until they pick a card
            // again. Programmatic setCamera calls report no active gesture, so
            // following does not cancel itself.
            onCameraChanged={(state) => {
              if (state?.gestures?.isGestureActive) followRef.current = false
            }}
            scaleBarEnabled={false}
            compassEnabled={false}
            // Mapbox's ToS requires the logo and OpenStreetMap's ODbL requires
            // the attribution, so both must stay visible. Top-left: the map's
            // own controls sit top-RIGHT and the roster floats along the bottom,
            // so this is the one corner nothing else wants. Their SIZE is not
            // adjustable — @rnmapbox/maps exposes only `*Enabled` and
            // `*Position` for the ornaments, so the (i) is as small as it comes.
            logoPosition={{ top: 8, left: 12 }}
            attributionPosition={{ top: 8, left: 92 }}
          >
            <Camera
              ref={cameraRef}
              // Wide fallback until a fix is known (avoids flashing a zoomed-in
              // random spot); the effect above then frames you + nearby family.
              defaultSettings={{
                centerCoordinate: initialCenter,
                zoomLevel: myLive || deviceCenter || livePins.length ? INITIAL_ZOOM : 3,
              }}
            />
            {/* Safety radius circle — a real geographic polygon, so it stays
                accurate at every zoom (Mapbox circle radii are in pixels). */}
            {activeWatch ? (
              <ShapeSource
                key={`safety-${styleEpoch}`}
                id="safety-radius"
                shape={circlePolygon(
                  { lat: activeWatch.center_lat, lng: activeWatch.center_lng },
                  activeWatch.radius_m,
                )}
              >
                <FillLayer id="safety-radius-fill" style={{ fillColor: c.accent, fillOpacity: 0.12 }} />
                <LineLayer
                  id="safety-radius-line"
                  style={{ lineColor: c.accent, lineWidth: 2, lineDasharray: [2, 2] }}
                />
              </ShapeSource>
            ) : null}

            {/* Geofence rings for the places I'm WATCHING — same styling as the
                safety radius, so an armed boundary looks like an armed boundary
                wherever it came from. Shown ONLY while a subscription exists:
                turning "notify me" off deletes the watcher row and the ring goes
                with it. Re-keyed on styleEpoch for the same reason the safety
                ring is: changing map style tears down every source added to it. */}
            {places
              .filter((pl) => placeWatches[pl.id])
              .map((pl) => (
                <ShapeSource
                  key={`place-ring-${pl.id}-${styleEpoch}`}
                  id={`place-ring-${pl.id}`}
                  shape={circlePolygon({ lat: pl.lat, lng: pl.lng }, pl.radius_m)}
                >
                  <FillLayer
                    id={`place-ring-fill-${pl.id}`}
                    style={{ fillColor: c.accent, fillOpacity: 0.12 }}
                  />
                  <LineLayer
                    id={`place-ring-line-${pl.id}`}
                    style={{ lineColor: c.accent, lineWidth: 2, lineDasharray: [2, 2] }}
                  />
                </ShapeSource>
              ))}

            {/* Saved places — drawn first so member pins sit on top. The label
                hangs BELOW its point (anchored at its top, pushed down past a
                pin's radius): centred on the point it covered whoever was
                standing there — at home you saw "Home" and not yourself. */}
            {places.map((pl) => (
              <MarkerView key={`place-${pl.id}`} coordinate={[pl.lng, pl.lat]} anchor={{ x: 0.5, y: 0 }}>
                <View pointerEvents="none" style={{ paddingTop: 28, alignItems: 'center' }}>
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    // Opaque so the place label stays readable over the map.
                    backgroundColor: c.sheet,
                    borderRadius: radius.pill,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderWidth: 1,
                    borderColor: c.border,
                  }}
                >
                  <Txt style={{ fontSize: 12 }}>{pl.icon}</Txt>
                  <Txt style={{ fontFamily: fonts.semibold, fontSize: 11, color: c.textMuted }}>
                    {pl.name}
                  </Txt>
                </View>
                </View>
              </MarkerView>
            ))}
            {livePins.map(({ p, loc }) => (
              <GlidingMarker key={p.email} coordinate={[loc.lng, loc.lat]} anchor={{ x: 0.5, y: 0.5 }}>
                <Pressable onPress={() => select(p.email)} accessibilityRole="button">
                  <View
                    style={
                      p.email === myEmail
                        ? { padding: 3, borderRadius: 28, backgroundColor: c.accentSoft }
                        : undefined
                    }
                  >
                    <MemberAvatar
                      name={nameFor(p.email)}
                      avatarPath={meta.avatars[p.email]}
                      color={colors[p.email] ?? c.accent}
                      size={44}
                    />
                  </View>
                </Pressable>
              </GlidingMarker>
            ))}
          </MapView>
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: sp.xl, gap: 6 }}>
            <MapPin size={30} color={c.textFaint} />
            <Txt variant="h2" style={{ textAlign: 'center' }}>
              {t('location.needToken.title')}
            </Txt>
            <Txt variant="muted" style={{ textAlign: 'center' }}>
              {t('location.needToken.body')}
            </Txt>
          </View>
        )}

        {/* Right-aligned overlays: a Live pill above the recenter button, kept on
            the right so Mapbox's top-left logo/attribution stay clear. */}
        {MAPBOX_TOKEN ? (
          <View style={{ position: 'absolute', top: sp.md, right: sp.lg, alignItems: 'flex-end', gap: sp.sm }}>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 7,
                backgroundColor: c.sheet,
                borderRadius: radius.pill,
                paddingVertical: 6,
                paddingHorizontal: 11,
                borderWidth: 1,
                borderColor: c.border,
              }}
            >
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.income }} />
              <Txt style={{ fontFamily: fonts.semibold, fontSize: 12, color: c.text }}>{t('location.live')}</Txt>
            </View>
            <Pressable
              onPress={recenter}
              accessibilityRole="button"
              accessibilityLabel={t('location.recenter')}
              style={{
                width: 40,
                height: 40,
                borderRadius: radius.md,
                backgroundColor: c.sheet,
                borderWidth: 1,
                borderColor: c.border,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Crosshair size={20} color={c.text} />
            </Pressable>
            {/* Map / Satellite / Terrain. Same control shape as recenter — it's
                another map control, not a feature. */}
            <Pressable
              onPress={() => setMapModeOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={t('location.mapMode.title')}
              style={{
                width: 40,
                height: 40,
                borderRadius: radius.md,
                backgroundColor: c.sheet,
                borderWidth: 1,
                borderColor: c.border,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Layers size={20} color={c.text} />
            </Pressable>
          </View>
        ) : null}

        {/* Breach alerts — pinned directly above the roster and kept there until
            dismissed, one row per member who crossed out. */}
        {breaches.length ? (
          <View
            style={{
              position: 'absolute',
              left: sp.lg,
              right: sp.lg,
              bottom: rosterHeight + sp.sm,
              gap: sp.sm,
            }}
          >
            {breaches.map((b) => (
              <View
                key={b.email}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: sp.sm,
                  backgroundColor: c.sheet,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  // An all-clear must not wear the alarm's colour.
                  borderColor: b.kind === 'left' ? c.expense : c.income,
                  paddingVertical: 10,
                  paddingHorizontal: sp.md,
                  ...FLOAT_SHADOW,
                }}
              >
                {b.kind === 'left' ? (
                  <ShieldAlert size={18} color={c.expense} />
                ) : (
                  <ShieldCheck size={18} color={c.income} />
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt
                    style={{ fontFamily: fonts.semibold, fontSize: 13, color: c.text }}
                    numberOfLines={1}
                  >
                    {b.title}
                  </Txt>
                  <Txt variant="faint" style={{ fontSize: 11 }} numberOfLines={1}>
                    {t('location.safety.breachBody', { dist: b.dist })}
                  </Txt>
                </View>
                <Pressable
                  onPress={() => setBreaches((prev) => prev.filter((x) => x.email !== b.email))}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.close')}
                >
                  <X size={16} color={c.textMuted} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        {/* The roster FLOATS on the map — no panel behind it, so the map reads
            edge to edge and the cards look like they're sitting on top of it.
            Each card brings its own opaque fill + shadow instead.
            One card per member, scrolled HORIZONTALLY so the roster is exactly
            as tall for a household of 2 as for one of 10. Your own card is the
            entry point to your sharing controls.
            NOTE: this strip still swallows touches over its full width even
            though it now looks like open map — a horizontal ScrollView has to
            claim the gesture. It's kept to exactly the cards' height so the
            dead band is as small as possible; pan the map above it. */}
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            paddingBottom: rosterGap,
          }}
        >
          <ScrollView
            ref={rosterRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              gap: sp.sm,
              paddingHorizontal: sp.lg,
              // Room for the cards' shadows — the scroll view clips to bounds.
              paddingVertical: ROSTER_SHADOW_PAD,
            }}
          >
            {rows.map((p) => {
              const loc = locByEmail.get(p.email)
              const live = isSharingLive(loc)
              const isMe = p.email === myEmail
              // The expanded card replaces the compact one in place — same
              // height, just wider, so the sheet never changes size.
              if (p.email === selected) {
                return (
                  <MemberDetailCard
                    key={p.email}
                    profile={p}
                    location={loc ?? null}
                    isMe={isMe}
                    color={colors[p.email] ?? c.accent}
                    avatarPath={meta.avatars[p.email]}
                    phone={meta.phones[p.email]}
                    myLive={myLive}
                    places={places}
                    watched={!!activeWatch?.watched.includes(p.email)}
                    onCollapse={() => setSelected(null)}
                    onNavigate={() =>
                      isSharingLive(loc) && setNavFor({ profile: p, to: { lat: loc.lat, lng: loc.lng } })
                    }
                    onNudge={() => setNudgeFor(p)}
                    onLaidOut={onExpandedLayout}
                  />
                )
              }
              return (
                <MemberCard
                  key={p.email}
                  name={isMe ? t('location.you') : p.display_name}
                  avatarPath={meta.avatars[p.email]}
                  color={colors[p.email] ?? c.accent}
                  status={statusLine(p.email)}
                  battery={live && loc.battery != null ? loc.battery : null}
                  watched={!!activeWatch?.watched.includes(p.email)}
                  onPress={() => select(p.email)}
                  onSettings={isMe ? () => setSharingOpen(true) : undefined}
                  sharing={
                    isMe ? (live ? 'on' : isPaused(loc) ? 'paused' : 'off') : undefined
                  }
                />
              )
            })}
          </ScrollView>
        </View>
      </View>

      {nudgeFor ? (
        <NudgePicker
          profile={nudgeFor}
          onClose={() => setNudgeFor(null)}
          onSent={(text) => setToast({ emoji: '👋', text })}
        />
      ) : null}

      {navFor ? (
        <NavPicker profile={navFor.profile} to={navFor.to} onClose={() => setNavFor(null)} />
      ) : null}

      {mapModeOpen ? (
        <MapModePicker
          mode={mapMode}
          // Preview the styles on ground you recognise: you, else whoever is
          // live. null when nothing is known yet — the cards fall back to blanks
          // rather than showing three pictures of the middle of Kansas.
          center={myLive ?? deviceCenter ?? livePins[0]?.loc ?? null}
          onPick={setMapMode}
          onClose={() => setMapModeOpen(false)}
        />
      ) : null}

      {safetyOpen ? (
        <SafetyRadiusSheet
          watch={activeWatch}
          profiles={profiles}
          colors={colors}
          locByEmail={locByEmail}
          myEmail={myEmail}
          myLive={myLive}
          avatars={meta.avatars}
          onChanged={() => void reloadWatch()}
          onClose={() => setSafetyOpen(false)}
        />
      ) : null}

      {placesOpen ? (
        <PlacesSheet
          profiles={profiles}
          myEmail={myEmail}
          colors={colors}
          onClose={() => setPlacesOpen(false)}
          onChanged={() => {
            void reloadPlaces()
            void reloadPlaceWatches()
          }}
          onShowOnMap={showPlaceOnMap}
        />
      ) : null}

      {sharingOpen ? (
        <SharingControls
          myLocation={myLoc ?? null}
          onChanged={(patch) => {
            if (patch) setMyOverride(patch)
            // The write already landed, so the refetch agrees with the override;
            // dropping it afterwards keeps the server as the source of truth.
            void Promise.resolve(revalidate()).finally(() => setMyOverride(null))
          }}
          onToast={setToast}
          onClose={() => setSharingOpen(false)}
        />
      ) : null}

      {/* First visit (and the "?"): what this screen can do. Never alongside
          another sheet — sibling Modals fail to present on iOS. */}
      {intro.open && !nudgeFor && !navFor && !mapModeOpen && !safetyOpen && !placesOpen && !sharingOpen ? (
        <WhereaboutsIntro onClose={intro.close} />
      ) : null}

      <Toast data={toast} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  round: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
