// Which currency this phone writes money in: the one of the COUNTRY the app was
// installed in (owner, 2027-01) — there is no setting. Nothing is converted; it
// only decides the symbol and the separators.
//
//   iOS: the Region in Settings (separate from the language).
//   Android: has no region setting — "pt-BR" is a LANGUAGE there, so a
//     Portuguese phone in Florida would read as Brazil. The time zone says
//     where the phone really is for the two countries we can tell (US, BR),
//     else the locale's currency. The first answer is kept, so a holiday abroad
//     doesn't flip the family's budget to another currency.
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Localization from 'expo-localization'
import { Platform } from 'react-native'

const KEY = 'oneroof-currency'

/** Separators as the currency's own country writes them, whatever the app
 *  language: "$1,234.50", "R$ 1.234,50". */
const LOCALE: Record<string, string> = { USD: 'en-US', BRL: 'pt-BR', MXN: 'es-MX', GBP: 'en-GB' }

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

let current = detect()
export const deviceCurrency = () => current

/** Android: go back to the currency of the first launch. Awaited by the i18n
 *  provider (app) and the widgets (headless). */
export async function loadCurrency(): Promise<string> {
  if (Platform.OS !== 'android') return current
  try {
    const saved = await AsyncStorage.getItem(KEY)
    if (isCode(saved)) current = saved
    else await AsyncStorage.setItem(KEY, current)
  } catch {
    /* keep what was detected */
  }
  return current
}

export function localeFor(currency: string): string {
  return LOCALE[currency] ?? Localization.getLocales()[0]?.languageTag ?? 'en-US'
}
