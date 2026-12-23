// Supabase client for React Native (Expo). Mirrors the PWA's client but uses
// Keychain-backed session persistence and the URL polyfill RN needs.
// Follows Supabase's official Expo guide.
import 'react-native-url-polyfill/auto'
import { AppState } from 'react-native'
import { createClient } from '@supabase/supabase-js'

import { secureSessionStore } from './secureSessionStore'

const url = process.env.EXPO_PUBLIC_SUPABASE_URL
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY

if (!url || !anon) {
  console.warn(
    '[supabase] Missing EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_ANON_KEY — copy .env.example to .env.local.',
  )
}

// React Native's Android HTTP client has NO connect or read timeout
// (OkHttpClientProvider: both 0), so a request on a socket that died — Wi-Fi
// ↔ 4G switch, a pooled keep-alive gone stale — waits forever. One hung token
// refresh then stalls EVERY later call (auth-js makes them all await the
// in-flight refresh): a phone in a game room kept showing a stale lobby, its
// "I'm ready" never answered and the host's moves never arrived, while the UI
// itself still responded (Android, 2026-12-19). Abort after a deadline so the
// call fails, the screen says so, and the next try opens a fresh connection.
// Storage gets longer: a document or photo upload on slow mobile data is slow,
// not dead.
const API_TIMEOUT_MS = 20_000
const STORAGE_TIMEOUT_MS = 120_000

const fetchWithTimeout: typeof fetch = (input, init) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const ms = href.includes('/storage/v1/') ? STORAGE_TIMEOUT_MS : API_TIMEOUT_MS
  const ctrl = new AbortController()
  const outer = init?.signal
  if (outer) {
    if (outer.aborted) ctrl.abort()
    else outer.addEventListener('abort', () => ctrl.abort(), { once: true })
  }
  const timer = setTimeout(() => ctrl.abort(), ms)
  return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer))
}

export const supabase = createClient(url ?? '', anon ?? '', {
  global: { fetch: fetchWithTimeout },
  auth: {
    // Keychain, not AsyncStorage — the refresh token is long-lived and
    // AsyncStorage is plaintext in the sandbox and swept into backups.
    // Migrates existing sessions across on first read, so nobody is signed out.
    storage: secureSessionStore,
    autoRefreshToken: true,
    persistSession: true,
    // Authorization-code + PKCE rather than the implicit flow, so tokens are
    // never carried in the oneroof:// redirect URL (custom schemes can be
    // claimed by other installed apps). The OAuth callers exchange the `code`.
    flowType: 'pkce',
    // No URL-based session detection on native (that's a web OAuth concern).
    detectSessionInUrl: false,
  },
})

// Supabase recommends pausing token auto-refresh while the app is backgrounded
// and resuming it on foreground.
AppState.addEventListener('change', (state) => {
  if (state === 'active') supabase.auth.startAutoRefresh()
  else supabase.auth.stopAutoRefresh()
})
