import { EARLY_SETTLE_MS, mayEndEarly } from '@/lib/assistantEarly'
import { WRITE_INTENTS } from '@/lib/assistantGuard'
import { SPEECH_SETTLE_MS } from '@/lib/voice'

describe('mayEndEarly', () => {
  it('lets a whole question end early', () => {
    expect(mayEndEarly('list_items', 'o que tem na lista de compras')).toBe(true)
    expect(mayEndEarly('pets_due', 'já deram comida pra Athena?')).toBe(true)
    expect(mayEndEarly('agenda', "what's on today")).toBe(true)
  })
  it('never for a request that writes', () => {
    for (const w of WRITE_INTENTS) expect(mayEndEarly(w, 'marca o dentista sexta')).toBe(false)
  })
  it('never for what leaves the sheet, the calculators or an unknown', () => {
    for (const i of ['open_app', 'open_document', 'start_game', 'call_member', 'split_bill', 'discount', 'better_deal', 'unknown', undefined]) {
      expect(mayEndEarly(i, 'abre o calendário')).toBe(false)
    }
  })
  it('never when the words end mid-phrase', () => {
    expect(mayEndEarly('list_items', 'o que tem na lista do')).toBe(false)
    expect(mayEndEarly('agenda', 'o que tem na agenda de')).toBe(false)
    expect(mayEndEarly('pets_due', 'did anyone feed the')).toBe(false)
  })
  it('still waits, and less than the usual pause', () => {
    expect(EARLY_SETTLE_MS).toBeGreaterThanOrEqual(800)
    expect(EARLY_SETTLE_MS).toBeLessThan(SPEECH_SETTLE_MS)
  })
})
