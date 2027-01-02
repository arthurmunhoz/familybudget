const mockLocale = { currencyCode: 'USD', regionCode: 'US', languageCode: 'en', languageTag: 'en-US' }
const mockZone = { timeZone: 'America/New_York' }
jest.mock('expo-localization', () => ({ getLocales: () => [mockLocale], getCalendars: () => [mockZone] }))

import { currencyFor } from '@/lib/currency'

const plain = (s: string) => s.replace(/\s/g, ' ')
/** lib/format as a phone in that time zone loads it. */
function formatOn(timeZone: string) {
  mockZone.timeZone = timeZone
  let mod!: typeof import('@/lib/format')
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('@/lib/format')
  })
  return mod
}
const us = formatOn('America/New_York')
const br = formatOn('America/Sao_Paulo')

describe('currencyFor', () => {
  it('iPhone: the Region setting decides, not the time zone', () => {
    expect(currencyFor('ios', 'BRL', 'America/New_York')).toBe('BRL')
    expect(currencyFor('ios', 'USD', 'America/Sao_Paulo')).toBe('USD')
  })
  it('Android: a Portuguese phone in Florida is still in the US', () => {
    expect(currencyFor('android', 'BRL', 'America/New_York')).toBe('USD')
    expect(currencyFor('android', 'USD', 'America/Recife')).toBe('BRL')
  })
  it('elsewhere the locale decides; dollars when nothing is known', () => {
    expect(currencyFor('android', 'EUR', 'Europe/Lisbon')).toBe('EUR')
    expect(currencyFor('ios', null, null)).toBe('USD')
  })
})

describe('money', () => {
  it('is written in the currency of the country', () => {
    expect(us.formatMoney(1234.5)).toBe('$1,234.50')
    expect(plain(br.formatMoney(1234.5))).toBe('R$ 1.234,50')
    expect([us.currencySymbol(), us.zeroAmount()]).toEqual(['$', '0.00'])
    expect([br.currencySymbol(), br.zeroAmount()]).toEqual(['R$', '0,00'])
    expect(plain(br.formatPerUnit(0.0125))).toBe('R$ 0,0125')
  })
  it("a scanned bill keeps its own currency, an unknown one takes the phone's", () => {
    expect(plain(us.formatMoneyIn(14.1, 'brl'))).toBe('R$ 14,10')
    expect(br.formatMoneyIn(14.1, 'USD')).toBe('$14.10')
    for (const c of [null, '', 'R$', 'reais']) expect(br.formatMoneyIn(5, c)).toBe(br.formatMoney(5))
  })
})

describe('parseAmount', () => {
  it('the last separator is the decimal one', () => {
    for (const f of [us, br]) {
      expect(f.parseAmount('1.234,50')).toBe(1234.5)
      expect(f.parseAmount('1,234.50')).toBe(1234.5)
      expect(f.parseAmount('12,50')).toBe(12.5)
      expect(f.parseAmount('12.5')).toBe(12.5)
    }
  })
  it('a stored amount survives the trip through the field', () => {
    expect([us.amountText(104.77), br.amountText(104.77)]).toEqual(['104.77', '104,77'])
    for (const f of [us, br]) for (const n of [0.5, 104.77, 1234, 1234.5]) expect(f.parseAmount(f.amountText(n))).toBe(n)
  })
  it('1.234 is a thousand only where the comma is the decimal', () => {
    expect(br.parseAmount('1.234')).toBe(1234)
    expect(br.parseAmount('0.500')).toBe(0.5)
    expect(us.parseAmount('1.234')).toBe(1.234)
  })
})

describe('dates follow the app language', () => {
  afterEach(() => us.setDateLang('en'))
  it('English as before', () => {
    expect(us.periodTitle('monthly', '2026-06-01')).toBe('June 2026')
    expect(us.periodTitle('weekly', '2026-06-08')).toBe('Week of Jun 8, 2026')
  })
  it('Portuguese and Spanish', () => {
    us.setDateLang('pt')
    expect(us.periodTitle('monthly', '2026-06-01')).toBe('Junho de 2026')
    expect(us.periodTitle('weekly', '2026-06-08')).toBe('Semana de 8 de jun. de 2026')
    expect(us.timeAgo(new Date(Date.now() - 5 * 60_000).toISOString())).toBe('há 5m')
    us.setDateLang('es')
    expect(us.periodTitle('monthly', '2026-06-01')).toBe('Junio de 2026')
  })
})

describe('the family currency wins over the country', () => {
  it('everything follows it, and null goes back to the country', () => {
    mockZone.timeZone = 'America/New_York'
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const cur = require('@/lib/currency') as typeof import('@/lib/currency')
      const f = require('@/lib/format') as typeof import('@/lib/format')
      /* eslint-enable @typescript-eslint/no-require-imports */
      const seen = jest.fn()
      cur.subscribeCurrency(seen)
      expect(f.formatMoney(10)).toBe('$10.00')
      cur.setFamilyCurrency('BRL')
      expect([plain(f.formatMoney(1234.5)), f.currencySymbol(), f.zeroAmount()]).toEqual(['R$ 1.234,50', 'R$', '0,00'])
      expect(cur.countryCurrency()).toBe('USD')
      cur.setFamilyCurrency('BRL')
      expect(seen).toHaveBeenCalledTimes(1)
      cur.setFamilyCurrency('CLP')
      expect([f.currencySymbol(), f.zeroAmount(), f.parseAmount('1.500')]).toEqual(['$', '0', 1500])
      cur.setFamilyCurrency('PEN')
      expect(f.currencySymbol()).toBe('S/')
      cur.setFamilyCurrency('nope')
      expect(f.formatMoney(10)).toBe('$10.00')
    })
  })
})
