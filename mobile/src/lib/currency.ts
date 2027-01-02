// The currency money is written in. The FAMILY has one (households.currency,
// migration 123), changed by the owner in Settings › Family. Until it has one,
// the phone uses the currency of the country the app was installed in (owner,
// 2027-01), and the owner's app saves that as the family's (lib/familyCurrency).
// Nothing is converted: only the symbol and the separators change.
//
// The country:
//   iOS: the Region in Settings (separate from the language).
//   Android: has no region setting — "pt-BR" is a LANGUAGE there, so a
//     Portuguese phone in Florida would read as Brazil. The time zone says
//     where the phone really is for the two countries we can tell (US, BR),
//     else the locale's currency. The first answer is kept, so a holiday abroad
//     doesn't flip the family's budget to another currency.
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Localization from 'expo-localization'
import { useSyncExternalStore } from 'react'
import { Platform } from 'react-native'

const KEY = 'oneroof-currency'

/** Separators as the currency's own country writes them, whatever the app
 *  language: "$1,234.50", "R$ 1.234,50". */
const LOCALE: Record<string, string> = {
  USD: 'en-US',
  BRL: 'pt-BR',
  MXN: 'es-MX',
  ARS: 'es-AR',
  CLP: 'es-CL',
  COP: 'es-CO',
  PEN: 'es-PE',
  UYU: 'es-UY',
  GBP: 'en-GB',
  CAD: 'en-CA',
  AUD: 'en-AU',
}

const BR_ZONE =
  /^(Brazil\/.+|America\/(Sao_Paulo|Bahia|Fortaleza|Recife|Maceio|Belem|Araguaina|Santarem|Manaus|Cuiaba|Campo_Grande|Porto_Velho|Boa_Vista|Rio_Branco|Porto_Acre|Eirunepe|Noronha))$/
const US_ZONE =
  /^(US\/.+|Pacific\/Honolulu|America\/(New_York|Detroit|Chicago|Denver|Phoenix|Los_Angeles|Anchorage|Boise|Juneau|Sitka|Nome|Adak|Metlakatla|Yakutat|Menominee|Indianapolis|Louisville|Indiana\/.+|Kentucky\/.+|North_Dakota\/.+))$/

const isCode = (v: unknown): v is string => typeof v === 'string' && /^[A-Z]{3}$/.test(v)

/** Pure, so it can be tested. */
export function currencyFor(os: string, localeCurrency: string | null, timeZone: string | null): string {
  if (os === 'android' && timeZone) {
    if (BR_ZONE.test(timeZone)) return 'BRL'
    if (US_ZONE.test(timeZone)) return 'USD'
  }
  return isCode(localeCurrency) ? localeCurrency : 'USD'
}

function detect(): string {
  try {
    return currencyFor(
      Platform.OS,
      Localization.getLocales()[0]?.currencyCode ?? null,
      Localization.getCalendars()[0]?.timeZone ?? null,
    )
  } catch {
    return 'USD'
  }
}

const FAMILY_KEY = 'oneroof-family-currency'

/** Offered in Settings, the likeliest first. */
export const CURRENCIES = ['BRL', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'MXN', 'ARS', 'CLP', 'COP', 'PEN', 'UYU']

let country = detect()
let family: string | null = null
const listeners = new Set<() => void>()

/** The currency everything is written in right now. */
export const activeCurrency = () => family ?? country
/** What this phone's country says — the default for a family without one. */
export const countryCurrency = () => country

function change(next: { country?: string; family?: string | null }): void {
  const before = activeCurrency()
  if (next.country !== undefined) country = next.country
  if (next.family !== undefined) family = next.family
  if (activeCurrency() !== before) listeners.forEach((fn) => fn())
}

/** The active currency, re-rendering when it changes. */
export function useCurrency(): string {
  return useSyncExternalStore(subscribeCurrency, activeCurrency)
}
export function subscribeCurrency(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** The family's currency as the server has it (null = none yet). Kept on the
 *  phone so the next launch, and the Android widgets, start right. */
export function setFamilyCurrency(code: string | null): void {
  const next = isCode(code) ? code : null
  change({ family: next })
  void (next ? AsyncStorage.setItem(FAMILY_KEY, next) : AsyncStorage.removeItem(FAMILY_KEY)).catch(() => {})
}

/** What this phone remembers: the family's currency and, on Android, the
 *  country of its first launch. Awaited by the i18n provider (app) and the
 *  widgets (headless). */
export async function loadCurrency(): Promise<void> {
  try {
    const saved = await AsyncStorage.getItem(FAMILY_KEY)
    let first: string | null = null
    if (Platform.OS === 'android') {
      first = await AsyncStorage.getItem(KEY)
      if (!isCode(first)) await AsyncStorage.setItem(KEY, country)
    }
    change({ family: isCode(saved) ? saved : null, ...(isCode(first) ? { country: first } : {}) })
  } catch {
    /* keep what was detected */
  }
}

export function localeFor(currency: string): string {
  return LOCALE[currency] ?? Localization.getLocales()[0]?.languageTag ?? 'en-US'
}
