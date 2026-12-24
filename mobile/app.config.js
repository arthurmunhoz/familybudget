// Dynamic Expo config layered on top of app.json. Everything static still lives
// in app.json; this file adds the NATIVE pieces the Whereabouts location feature
// needs — the Mapbox SDK plugin, expo-location with background enabled, iOS
// background mode + Always-permission strings, and Android location permissions.
//
// Secrets stay OUT of source:
//   • RNMAPBOX_DOWNLOAD_TOKEN — Mapbox *secret* download token, needed only at
//     build time to fetch the native SDK. Set it as a shell env / EAS secret.
//   • EXPO_PUBLIC_MAPBOX_TOKEN — Mapbox *public* token, read at runtime by the
//     map + Directions call (see src/lib/location.ts, src/apps/location).
// None of this takes effect until a native rebuild (`npx expo prebuild` or an
// EAS dev build). See mobile/WHEREABOUTS-SETUP.md.
//
// It also wires FCM for Android push, but only if google-services.json is
// actually present — see the comment on googleServicesFile below.
const fs = require('node:fs')
const path = require('node:path')

// Android push (Nudges, the daily digest, ack + live-wake silent pushes) is
// delivered by FCM, which needs this Firebase config file in the build. Setting
// the key unconditionally would make `expo prebuild`/EAS FAIL on a missing file,
// so it's attached only when the file exists: drop it in and Android push wires
// itself up; leave it out and iOS builds carry on unaffected. The file is
// gitignored (it's per-Firebase-project config, not a secret but not ours to
// commit), so CI/EAS needs it supplied — see PLAY-STORE-RELEASE.md §1.1.
// EAS never uploads a gitignored file, even one referenced here — it warns
// "not checked in to your repository and won't be uploaded to the builder" and
// then builds WITHOUT it, so push dies silently. The supported route is a FILE
// env var: `GOOGLE_SERVICES_JSON` is materialised on the builder and its value is
// the absolute path to it. Locally that var is unset and we fall back to the file
// on disk, so `expo prebuild` / `run:android` still work.
//   npx eas env:create --name GOOGLE_SERVICES_JSON --type file \
//     --value ./google-services.json --visibility secret --scope project \
//     --environment production --environment preview --environment development
const GOOGLE_SERVICES = path.join(__dirname, 'google-services.json')
const googleServicesFile =
  process.env.GOOGLE_SERVICES_JSON ??
  (fs.existsSync(GOOGLE_SERVICES) ? './google-services.json' : undefined)

// WHEREABOUTS ON ANDROID — the one switch. OFF for the first Play release
// (2026-10): Android v1 ships without the family map. With it off, the Android
// build declares NO location permission and NO location foreground service
// (they're stripped from every library's manifest, Mapbox's and
// expo-location's included), so Play asks for no location declarations, and
// the JS hides the feature (`src/lib/features.ts` reads `extra.whereaboutsAndroid`).
// To bring it back: set this to true and rebuild. `WHEREABOUTS_ANDROID=1|0`
// overrides it for a one-off build without a commit. iOS is never affected.
const WHEREABOUTS_ON_ANDROID =
  process.env.WHEREABOUTS_ANDROID != null ? process.env.WHEREABOUTS_ANDROID === '1' : false

const ANDROID_LOCATION_PERMISSIONS = [
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_BACKGROUND_LOCATION',
  'android.permission.FOREGROUND_SERVICE_LOCATION',
]

/** R8 on Android release builds (2026-11-15). Play flagged release 22 (1.6.0):
 *  "DEX code optimization is below our threshold — Obfuscation (2%)", fix by
 *  Feb 2027 or visibility/publishing may suffer. The Expo template reads this
 *  gradle property into `minifyEnabled`; it shrinks and obfuscates the Java/
 *  Kotlin code (the JS bundle is untouched). Resource shrinking stays off: it
 *  is not what Play measures and it can drop resources looked up by name.
 *  A library missing its keep rules only fails at RUNTIME in a release build,
 *  so every Android release must be opened on a real phone before upload. */
// Keep equal to GOOGLE_IOS_CLIENT_ID in src/lib/googleNative.ts.
const GOOGLE_IOS_CLIENT_ID = '528369183381-mji8rj24o4lavrksftdgntrmoakubej6.apps.googleusercontent.com'

// Meta (Facebook) SDK — iOS ONLY, and only so Meta Ads can count installs of
// its "App promotion" campaigns (Ads Manager refuses the app for iOS 14.5+
// without it: "can't use Aggregated Event Measurement"). The native SDK starts
// itself from these Info.plist keys (react-native-fbsdk-next's Expo AppDelegate
// subscriber); NO JS imports it and no custom event is ever logged. It reads no
// IDFA and there is no tracking prompt (no NSUserTrackingUsageDescription).
// The client token is not a secret: it ships inside every app binary.
// Android does not link the library (package.json expo.autolinking.android.exclude).
const META_APP_ID = '1170797675351291'
const META_CLIENT_TOKEN = 'f5420a0c39d7c7e5acfa5441e3f2fef8'
// Meta's SKAdNetwork ids (developers.facebook.com/docs/SKAdNetwork).
const META_SKAN_IDS = ['v9wttpbfk9.skadnetwork', 'n38lu8286q.skadnetwork']

const ANDROID_KEEP_RULES = `
# One Roof (app.config.js withAndroidMinify). Classes Android loads BY NAME,
# which R8 cannot see and renames or drops:
# expo-modules-core's manifest names the headless app loader in a <meta-data>
# value; expo-task-manager / expo-notifications look it up to run background
# tasks with the app closed (pet reminders, silent pushes). Without this the
# app works in the foreground and logs ClassNotFoundException in background.
-keep class expo.modules.adapters.react.apploader.** { *; }
-keep class expo.modules.apploader.** { *; }
-keep class * implements expo.modules.apploader.HeadlessAppLoader { *; }
# Home-screen widgets (react-native-android-widget): the providers are named in
# the manifest, and the library builds its views from class names.
-keep class one.roof.family.organizer.widget.** { *; }
-keep class com.reactnativeandroidwidget.** { *; }
`

function withAndroidMinify(config) {
  const { withGradleProperties, withDangerousMod } = require('expo/config-plugins')
  const fs = require('fs')
  const path = require('path')
  config = withDangerousMod(config, [
    'android',
    (mod) => {
      const file = path.join(mod.modRequest.platformProjectRoot, 'app', 'proguard-rules.pro')
      const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
      if (!cur.includes('withAndroidMinify')) fs.writeFileSync(file, cur + ANDROID_KEEP_RULES)
      return mod
    },
  ])
  return withGradleProperties(config, (mod) => {
    const key = 'android.enableMinifyInReleaseBuilds'
    mod.modResults = mod.modResults.filter((p) => !(p.type === 'property' && p.key === key))
    mod.modResults.push({ type: 'property', key, value: 'true' })
    return mod
  })
}

/** With Whereabouts off on Android, drop expo-location's foreground service
 *  from the merged manifest. A declared `foregroundServiceType="location"`
 *  service is itself something Play asks you to justify, even if never started. */
function withoutAndroidLocationService(config) {
  const { withAndroidManifest } = require('expo/config-plugins')
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest
    manifest.$ = { ...manifest.$, 'xmlns:tools': 'http://schemas.android.com/tools' }
    const app = manifest.application?.[0]
    if (app) {
      const name = 'expo.modules.location.services.LocationTaskService'
      app.service = (app.service ?? []).filter((s) => s.$?.['android:name'] !== name)
      app.service.push({ $: { 'android:name': name, 'tools:node': 'remove' } })
    }
    return mod
  })
}

module.exports = ({ config }) => {
  const ios = config.ios ?? {}
  const android = config.android ?? {}
  const infoPlist = ios.infoPlist ?? {}
  const bgModes = infoPlist.UIBackgroundModes ?? []

  return {
    ...config,
    ios: {
      ...ios,
      infoPlist: {
        ...infoPlist,
        NSLocationWhenInUseUsageDescription:
          'One Roof shows where your household is and shares your location with them.',
        NSLocationAlwaysAndWhenInUseUsageDescription:
          'One Roof keeps your location up to date for your household — even in the background — so they can see where you are and get there.',
        // The legacy iOS-10 key. expo-location's plugin fills it with the
        // placeholder "Allow $(PRODUCT_NAME) to access your location", which is
        // exactly the kind of generic string App Review flags — say the same
        // thing the modern key says.
        NSLocationAlwaysUsageDescription:
          'One Roof keeps your location up to date for your household — even in the background — so they can see where you are and get there.',
        UIBackgroundModes: bgModes.includes('location') ? bgModes : [...bgModes, 'location'],
        // Lets Linking.canOpenURL reach the Google Maps / Waze apps for one-tap navigate.
        LSApplicationQueriesSchemes: Array.from(
          new Set([...(infoPlist.LSApplicationQueriesSchemes ?? []), 'comgooglemaps', 'waze']),
        ),
        FacebookAppID: META_APP_ID,
        FacebookClientToken: META_CLIENT_TOKEN,
        FacebookDisplayName: 'One Roof',
        FacebookAutoInitEnabled: true,
        FacebookAutoLogAppEventsEnabled: true,
        FacebookAdvertiserIDCollectionEnabled: false,
        SKAdNetworkItems: [
          ...(infoPlist.SKAdNetworkItems ?? []),
          ...META_SKAN_IDS.map((id) => ({ SKAdNetworkIdentifier: id })),
        ],
      },
    },
    android: {
      ...android,
      ...(googleServicesFile ? { googleServicesFile } : {}),
      permissions: Array.from(
        new Set([
          ...(android.permissions ?? []),
          ...(WHEREABOUTS_ON_ANDROID
            ? [...ANDROID_LOCATION_PERMISSIONS, 'android.permission.FOREGROUND_SERVICE']
            : []),
        ]),
      ),
      // `blockedPermissions` becomes tools:node="remove", which also strips the
      // permissions that LIBRARY manifests (Mapbox, expo-location) declare.
      ...(WHEREABOUTS_ON_ANDROID
        ? {}
        : {
            blockedPermissions: Array.from(
              new Set([...(android.blockedPermissions ?? []), ...ANDROID_LOCATION_PERMISSIONS]),
            ),
          }),
    },
    extra: { ...(config.extra ?? {}), whereaboutsAndroid: WHEREABOUTS_ON_ANDROID },
    plugins: [
      ...(config.plugins ?? []),
      // Keychain storage for the Supabase auth session (see lib/secureSessionStore.ts).
      'expo-secure-store',
      [
        'expo-location',
        {
          locationWhenInUsePermission:
            'One Roof shows where your household is and shares your location with them.',
          locationAlwaysAndWhenInUsePermission:
            'One Roof keeps your location up to date for your household — even in the background.',
          isAndroidBackgroundLocationEnabled: WHEREABOUTS_ON_ANDROID,
          isAndroidForegroundServiceEnabled: WHEREABOUTS_ON_ANDROID,
          isIosBackgroundLocationEnabled: true,
        },
      ],
      ...(WHEREABOUTS_ON_ANDROID ? [] : [withoutAndroidLocationService]),
      withAndroidMinify,
      // Android home-screen widgets (src/widgets/android). Names must match
      // WIDGETS in widgets.tsx — and, for parity, the iOS widget kinds.
      [
        'react-native-android-widget',
        {
          widgets: [
            { name: 'TodayWidget', label: 'Today', description: 'Your day: agenda and weather', minWidth: '250dp', minHeight: '110dp', targetCellWidth: 4, targetCellHeight: 2, resizeMode: 'horizontal|vertical', updatePeriodMillis: 1800000 },
            { name: 'NudgesWidget', label: 'Nudges', description: 'Send a nudge in two taps', minWidth: '250dp', minHeight: '110dp', targetCellWidth: 4, targetCellHeight: 2, resizeMode: 'horizontal|vertical' },
            { name: 'BudgetWidget', label: 'Money', description: 'Balance of your budget', minWidth: '110dp', minHeight: '110dp', targetCellWidth: 2, targetCellHeight: 2, resizeMode: 'horizontal|vertical', updatePeriodMillis: 1800000 },
            { name: 'PetCareWidget', label: 'Pet care', description: "Today's routine, tick it off", minWidth: '180dp', minHeight: '110dp', targetCellWidth: 3, targetCellHeight: 2, resizeMode: 'horizontal|vertical', updatePeriodMillis: 1800000 },
            { name: 'NoteWidget', label: 'Note', description: 'The latest hand-drawn note', minWidth: '110dp', minHeight: '110dp', targetCellWidth: 2, targetCellHeight: 2, resizeMode: 'horizontal|vertical', updatePeriodMillis: 1800000 },
            { name: 'ListsWidget', label: 'Lists', description: 'Your shopping list, tick items off', minWidth: '180dp', minHeight: '110dp', targetCellWidth: 3, targetCellHeight: 3, resizeMode: 'horizontal|vertical', updatePeriodMillis: 1800000 },
          ],
        },
      ],
      // Native Google sign-in (src/lib/googleNative.ts). iOS returns through a
      // URL scheme that is the iOS client id reversed, and the plugin refuses
      // to run without it — so it is only added once that client exists.
      // Android needs no plugin (autolinked; it signs with the web client id).
      ...(GOOGLE_IOS_CLIENT_ID
        ? [
            [
              '@react-native-google-signin/google-signin',
              { iosUrlScheme: 'com.googleusercontent.apps.' + GOOGLE_IOS_CLIENT_ID.replace('.apps.googleusercontent.com', '') },
            ],
          ]
        : []),
      [
        '@rnmapbox/maps',
        {
          RNMapboxMapsDownloadToken: process.env.RNMAPBOX_DOWNLOAD_TOKEN ?? '',
        },
      ],
    ],
  }
}
