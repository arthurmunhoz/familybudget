import { formatMoney, formatMoneyIn } from '@/lib/format'

const plain = (s: string) => s.replace(/\s/g, ' ')

describe('formatMoneyIn', () => {
  it('writes a Brazilian bill in reais', () => {
    expect(plain(formatMoneyIn(14.1, 'BRL'))).toBe('R$ 14,10')
    expect(plain(formatMoneyIn(1386, 'brl'))).toBe('R$ 1.386,00')
  })
  it('keeps dollars for a US bill or an unknown currency', () => {
    for (const c of ['USD', null, '', 'R$', 'reais']) {
      expect(formatMoneyIn(1386, c)).toBe(formatMoney(1386))
    }
  })
})
