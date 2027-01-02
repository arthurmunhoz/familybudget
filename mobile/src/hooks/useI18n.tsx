// Per-user interface language (EN/ES/PT-BR). Initializes from the device locale,
// then adopts the signed-in user's saved choice from user_settings; changing it
// writes back so it follows the user across devices. RN port of the PWA hook
// (AsyncStorage instead of localStorage).
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import { AppState } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'

import { loadCurrency, subscribeCurrency } from '../lib/currency'
import { syncFamilyCurrency } from '../lib/familyCurrency'
import { setDateLang } from '../lib/format'
import { syncMoneySymbol } from '../lib/widget'
import { DICTS, detectLang, type Lang, type TKey } from '../lib/i18n'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'

type Vars = Record<string, string | number>

interface I18nState {
  lang: Lang
  setLang: (l: Lang) => void
  t: (key: TKey, vars?: Vars) => string
}

const I18nContext = createContext<I18nState | null>(null)
const CACHE = 'oneroof-lang'

/** Replace {name} placeholders; pick a "one|many" plural by a `count` var. */
function interpolate(str: string, vars?: Vars): string {
  if (!vars) return str
  let s = str
  if (typeof vars.count === 'number' && s.includes('|')) {
    const [one, many] = s.split('|')
    s = vars.count === 1 ? one : many
  }
  return s.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`))
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const { profile } = useAuth()
  const email = profile?.email ?? null
  const [lang, setLangState] = useState<Lang>(() => detectLang())

  // lib/format's date helpers write in this language. During render, so the
  // children of this very render already read it.
  setDateLang(lang)

  // The family's currency: what this phone remembers at once, then the server's
  // answer on login, on a family switch and on every return to the app (the
  // owner may have changed it on another phone). Screens redraw through the key
  // in _layout's screenLayout; the widget symbol follows here.
  useEffect(() => {
    void loadCurrency().then(syncMoneySymbol)
    return subscribeCurrency(syncMoneySymbol)
  }, [])
  const household = profile?.household_id ?? null
  const isOwner = profile?.role === 'owner'
  useEffect(() => {
    if (!household) return
    let gone = false
    const sync = () => void syncFamilyCurrency(household, isOwner, () => gone).catch(() => {})
    sync()
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') sync()
    })
    return () => {
      gone = true
      sub.remove()
    }
  }, [household, isOwner])

  // Hydrate the cached choice on mount.
  useEffect(() => {
    let active = true
    AsyncStorage.getItem(CACHE).then((v) => {
      if (active && v) setLangState(v as Lang)
    })
    return () => {
      active = false
    }
  }, [])

  // Once signed in, adopt the user's saved language.
  useEffect(() => {
    if (!email) return
    let cancelled = false
    supabase
      .from('user_settings')
      .select('language')
      .eq('email', email)
      .maybeSingle()
      .then(async ({ data, error }) => {
        if (cancelled || error) return
        if (!data) {
          // No settings row yet: save the language this phone is showing, so
          // the server writes pushes (the morning digest, game invites) in it
          // instead of English — and so the row another setting creates later
          // doesn't start at the column's default 'en' and flip the app.
          // Never overwrites a row that appeared meanwhile.
          const mine = ((await AsyncStorage.getItem(CACHE)) as Lang | null) ?? detectLang()
          await supabase
            .from('user_settings')
            .upsert({ email, language: mine }, { onConflict: 'email', ignoreDuplicates: true })
          return
        }
        if (!data.language) return
        AsyncStorage.setItem(CACHE, data.language)
        setLangState(data.language as Lang)
      })
    return () => {
      cancelled = true
    }
  }, [email])

  const setLang = useCallback(
    (l: Lang) => {
      setLangState(l)
      AsyncStorage.setItem(CACHE, l)
      if (email) {
        supabase
          .from('user_settings')
          .upsert({ email, language: l, updated_at: new Date().toISOString() })
          .then(() => {})
      }
    },
    [email],
  )

  const t = useCallback(
    (key: TKey, vars?: Vars) => interpolate(DICTS[lang][key] ?? DICTS.en[key] ?? key, vars),
    [lang],
  )

  return <I18nContext.Provider value={{ lang, setLang, t }}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nState {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used within I18nProvider')
  return ctx
}
