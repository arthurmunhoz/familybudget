// The shopping outbox must never lose an op: two adds in the same tick
// ("milk, eggs"), or one made while an earlier one is being sent.
const mockStore = new Map<string, string>()
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => mockStore.get(k) ?? null,
    setItem: async (k: string, v: string) => void mockStore.set(k, v),
  },
}))

const mockInserted: string[] = []
let mockDuringInsert: (() => void) | null = null
jest.mock('@/lib/supabase', () => ({
  supabase: {
    from: () => ({
      insert: (row: { label: string }) => ({
        select: () => ({
          single: async () => {
            mockDuringInsert?.()
            mockDuringInsert = null
            await new Promise((r) => setTimeout(r, 5))
            mockInserted.push(row.label)
            return { data: { id: `real-${row.label}` }, error: null }
          },
        }),
      }),
    }),
  },
}))

import { enqueueOp, flushShoppingOutbox, hasPendingOps, type ShoppingOp } from '@/lib/offline'

const add = (label: string): ShoppingOp => ({
  k: 'item.add', tempId: `tmp-${label}`, label, store_id: null, added_by: 'a@example.com',
})

beforeEach(() => {
  mockStore.clear()
  mockInserted.length = 0
})

test('items added in the same tick are all sent, in order', async () => {
  void enqueueOp(add('milk'))
  void enqueueOp(add('eggs'))
  void enqueueOp(add('bread'))
  await flushShoppingOutbox()
  expect(mockInserted).toEqual(['milk', 'eggs', 'bread'])
  expect(await hasPendingOps()).toBe(false)
})

test('an item added while another is being sent is kept', async () => {
  await enqueueOp(add('milk'))
  mockDuringInsert = () => void enqueueOp(add('eggs'))
  await flushShoppingOutbox()
  expect(mockInserted).toEqual(['milk', 'eggs'])
  expect(await hasPendingOps()).toBe(false)
})
