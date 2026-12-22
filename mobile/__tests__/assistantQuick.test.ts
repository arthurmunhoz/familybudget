import { quickIntent, sameWords } from '@/lib/assistantQuick'

const LISTS = ['Costco', 'Walmart', 'Mercado', 'Farmácia']

describe('quickIntent', () => {
  it.each([
    'O que tem na lista de compras?',
    'o que tem na lista',
    'o que falta comprar?',
    'mostra a lista de compras',
    'Lista de compras.',
    "What's on the shopping list?",
    'what do we need to buy?',
    '¿Qué hay en la lista de compras?',
  ])('reads the whole list for "%s"', (text) => {
    expect(quickIntent(text, LISTS)).toEqual({ intent: 'list_items', store: '' })
  })

  it.each([
    ['o que tem na lista do Costco?', 'Costco'],
    ['o que tem na lista da farmacia', 'Farmácia'],
    ["what's on the Walmart list?", 'Walmart'],
  ])('reads one named list for "%s"', (text, store) => {
    expect(quickIntent(text, LISTS)).toEqual({ intent: 'list_items', store })
  })

  it.each([
    'o que tem na lista de tarefas',
    'o que tem na lista do Publix',
    'tem leite na lista?',
    'põe leite na lista de compras',
    'abre a lista de compras',
    'limpa a lista de compras',
    'o que tem na lista de compras e na agenda',
    'quantos itens tem na lista',
    'o que tem hoje',
  ])('leaves "%s" to the server', (text) => {
    expect(quickIntent(text, LISTS)).toBeNull()
  })

  it('compares transcripts by their words', () => {
    expect(sameWords('O que tem na agenda de amanhã?', 'o que tem na agenda de amanha')).toBe(true)
    expect(sameWords('o que tem na agenda', 'o que tem na agenda de amanhã')).toBe(false)
  })
})
