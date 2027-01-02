import type { Period } from './types'

import { activeCurrency, localeFor } from './currency'
import type { Lang } from './i18n'

// ── Money ────────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.NumberFormat>()

function moneyFormat(code: string, maxDigits?: number): Intl.NumberFormat {
  const key = `${code}:${maxDigits ?? ''}`
  let fmt = formats.get(key)
  if (!fmt) {
    const opts = { style: 'currency', currency: code, maximumFractionDigits: maxDigits } as const
    try {
      fmt = new Intl.NumberFormat(localeFor(code), opts)
    } catch {
      fmt = new Intl.NumberFormat('en-US', opts)
    }
    formats.set(key, fmt)
  }
  return fmt
}

/** Money in the family's currency (see lib/currency): "$14.10", "R$ 14,10". */
export function formatMoney(amount: number): string {
  return moneyFormat(activeCurrency()).format(amount)
}

/** Money in a given currency, for amounts read off a document that has its own
 *  (a scanned bill). An unknown or malformed code falls back to formatMoney. */
export function formatMoneyIn(amount: number, currency: string | null): string {
  const code = currency?.trim().toUpperCase()
  return code && /^[A-Z]{3}$/.test(code) ? moneyFormat(code).format(amount) : formatMoney(amount)
}

/** With extra precision for tiny per-unit prices: "R$ 0,0125". */
export function formatPerUnit(amount: number): string {
  return moneyFormat(activeCurrency(), 4).format(amount)
}

/** Just the symbol ("R$"), for the amount fields. */
export function currencySymbol(): string {
  return formatMoney(0).replace(/[\d.,\s]/g, '') || '$'
}

const commaDecimal = () => {
  try {
    return new Intl.NumberFormat(localeFor(activeCurrency())).format(1.5).includes(',')
  } catch {
    return false
  }
}

/** The empty amount field's hint: "0.00" / "0,00" ("0" for a currency
 *  without cents). */
export const zeroAmount = () => formatMoney(0).replace(/[^\d.,]/g, '').replace(/^[.,]+|[.,]+$/g, '')

/** A stored amount as the text of an amount field: "104,77" where the comma is
 *  the decimal, so it reads like what the person would type. */
export const amountText = (n: number) => (commaDecimal() ? String(n).replace('.', ',') : String(n))

/** Parse a user-typed amount; blank/garbage → 0. With both separators the LAST
 *  one is the decimal ("1,234.50", "1.234,50"). A lone comma is a decimal comma
 *  — the iOS decimal pad types the device locale's separator. A dot before
 *  groups of three is a thousands dot only where the comma is the decimal. */
export function parseAmount(s: string): number {
  const commas = (s.match(/,/g) ?? []).length
  let clean: string
  if (commas && s.includes('.')) {
    clean = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')
  } else if (commas) {
    clean = commas === 1 ? s.replace(',', '.') : s.replace(/,/g, '')
  } else {
    clean = commaDecimal() && /^[1-9]\d{0,2}(\.\d{3})+$/.test(s.trim()) ? s.replace(/\./g, '') : s
  }
  const n = parseFloat(clean)
  return Number.isFinite(n) ? n : 0
}

// ── Dates ────────────────────────────────────────────────────────────────────

const DATE_LOCALE: Record<Lang, string> = { en: 'en-US', es: 'es', pt: 'pt-BR' }
let dateLang: Lang = 'en'

/** The language dates are written in — kept in step by the i18n provider, so
 *  the helpers below stay plain functions. */
export function setDateLang(lang: Lang): void {
  dateLang = lang
}

const inLang = (d: Date, opts: Intl.DateTimeFormatOptions) => d.toLocaleDateString(DATE_LOCALE[dateLang], opts)
/** Portuguese and Spanish write months and weekdays in lower case; a label on
 *  its own still starts with a capital. */
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function parseISO(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function toISO(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

export function addDaysISO(iso: string, n: number): string {
  const d = parseISO(iso)
  d.setDate(d.getDate() + n)
  return toISO(d)
}

/** Whole days from a to b (positive when b is later) */
export function daysBetweenISO(a: string, b: string): number {
  return Math.round((parseISO(b).getTime() - parseISO(a).getTime()) / 86_400_000)
}

/** Inclusive last day of a period starting at startISO */
export function periodEndISO(period: Period, startISO: string): string {
  if (period === 'daily') return startISO
  if (period === 'weekly') return addDaysISO(startISO, 6)
  const d = parseISO(startISO)
  return toISO(new Date(d.getFullYear(), d.getMonth() + 1, 0))
}

export function periodLengthDays(period: Period, startISO: string): number {
  return daysBetweenISO(startISO, periodEndISO(period, startISO)) + 1
}

/** Short list label: "Jun 2026" / "Jun 8 – Jun 14, 2026" / "Jun 11, 2026" */
export function periodLabel(period: Period, startISO: string): string {
  const start = parseISO(startISO)
  if (period === 'monthly') {
    return cap(inLang(start, { month: 'short', year: 'numeric' }))
  }
  if (period === 'weekly') {
    const startStr = inLang(start, { month: 'short', day: 'numeric' })
    return `${startStr} – ${formatDay(periodEndISO('weekly', startISO))}`
  }
  return formatDay(startISO)
}

const WEEK_OF: Record<Lang, (day: string) => string> = {
  en: (d) => `Week of ${d}`,
  es: (d) => `Semana del ${d}`,
  pt: (d) => `Semana de ${d}`,
}

/** Long detail-page title: "June 2026" / "Week of Jun 8, 2026" / "Thursday, Jun 11, 2026" */
export function periodTitle(period: Period, startISO: string): string {
  const start = parseISO(startISO)
  if (period === 'monthly') {
    return cap(inLang(start, { month: 'long', year: 'numeric' }))
  }
  if (period === 'weekly') return WEEK_OF[dateLang](formatDay(startISO))
  return cap(
    inLang(start, {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }),
  )
}

/** Start of the period containing today (weeks start on Sunday) */
export function currentPeriodStart(period: Period): string {
  const now = new Date()
  if (period === 'daily') return todayISO()
  if (period === 'weekly') {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay())
    return toISO(d)
  }
  return toISO(new Date(now.getFullYear(), now.getMonth(), 1))
}

export function nextPeriodStart(period: Period, startISO: string): string {
  if (period === 'daily') return addDaysISO(startISO, 1)
  if (period === 'weekly') return addDaysISO(startISO, 7)
  const d = parseISO(startISO)
  return toISO(new Date(d.getFullYear(), d.getMonth() + 1, 1))
}

export function prevPeriodStart(period: Period, startISO: string): string {
  if (period === 'daily') return addDaysISO(startISO, -1)
  if (period === 'weekly') return addDaysISO(startISO, -7)
  const d = parseISO(startISO)
  return toISO(new Date(d.getFullYear(), d.getMonth() - 1, 1))
}

/** "Jun 9, 2026" from "2026-06-09" */
export function formatDay(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  return inLang(new Date(y, m - 1, d), {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

/** "Mon, Jun 9" from "2026-06-09" — used for day section headers */
export function formatDayHeading(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  return cap(
    inLang(new Date(y, m - 1, d), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }),
  )
}

/** "Nov 3" / "3 de nov." — no year, for tight spots. */
export function formatDayShort(isoDate: string): string {
  return inLang(parseISO(isoDate), { month: 'short', day: 'numeric' })
}

/** "Arthur Munhoz Silva" → "Arthur S." — first name plus last-name initial. */
export function shortName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/)
  if (parts.length < 2) return parts[0] ?? ''
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`
}

export function todayISO(): string {
  const now = new Date()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${m}-${d}`
}

export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

/** "<1m" / "45m" / "2h 15m" from a number of seconds */
export function formatDuration(totalSeconds: number): string {
  const minutes = Math.round(totalSeconds / 60)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

const AGO: Record<Lang, { now: string; ago: (v: string) => string }> = {
  en: { now: 'just now', ago: (v) => `${v} ago` },
  es: { now: 'ahora', ago: (v) => `hace ${v}` },
  pt: { now: 'agora', ago: (v) => `há ${v}` },
}

/** "just now" / "5m ago" / "3h ago" / "2d ago" from a timestamptz */
export function timeAgo(iso: string): string {
  const { now, ago } = AGO[dateLang]
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000
  if (seconds < 60) return now
  if (seconds < 3600) return ago(`${Math.floor(seconds / 60)}m`)
  if (seconds < 86400) return ago(`${Math.floor(seconds / 3600)}h`)
  return ago(`${Math.floor(seconds / 86400)}d`)
}

/** Pretty-print a US 10-digit phone as "(415) 555-0182" (or "+1 (…)" with a
 *  leading country code). Anything else (international, partial) is returned
 *  unchanged so non-US numbers aren't mangled. */
export function formatPhone(value: string): string {
  const digits = value.replace(/\D/g, '')
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
  }
  if (digits.length === 11 && digits[0] === '1') {
    const d = digits.slice(1)
    return `+1 (${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
  }
  return value.trim()
}
