// Offline support for the shopping list — the native port of the PWA's
// src/lib/offline.ts. AsyncStorage replaces localStorage, so the durable
// helpers are async here. The outbox queues mutations made with no connection
// (the "no wifi at Costco" case) and replays them, in order, on reconnect.
import AsyncStorage from '@react-native-async-storage/async-storage'

import { supabase } from './supabase'
import type { ShoppingItem, ShoppingStore } from './types'

/** Durable JSON storage — survives app restarts, unlike the in-memory query
 *  cache. Used so the shopping list is readable with no connection. */
export async function loadLocal<T>(key: string): Promise<T | undefined> {
  try {
    const raw = await AsyncStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : undefined
  } catch {
    return undefined
  }
}
export async function saveLocal<T>(key: string, value: T): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value))
  } catch {
    // storage full / unavailable — in-memory state still works this session
  }
}

export const LOCAL_ITEMS = 'shopping:items'
export const LOCAL_STORES = 'shopping:stores'

// ── Shopping list offline outbox ─────────────────────────────────────────────

const OUTBOX_KEY = 'shopping:outbox'

export type ShoppingOp =
  | { k: 'item.add'; tempId: string; label: string; store_id: string | null; added_by: string }
  | { k: 'item.toggle'; id: string; checked: boolean }
  | { k: 'item.remove'; id: string }
  | { k: 'item.clearChecked' }
  | { k: 'store.add'; tempId: string; name: string; slug: string | null; color?: string | null }
  | { k: 'store.update'; id: string; name: string; color: string | null }
  | { k: 'store.remove'; id: string }

/** Every read-then-write of the queue goes through here, one at a time.
 *  AsyncStorage is async, so two overlapping ones read the same queue and the
 *  second write erases the first: "milk, eggs" only ever saved the eggs. */
let queueTurn: Promise<unknown> = Promise.resolve()
function updateQueue(change: (q: ShoppingOp[]) => ShoppingOp[]): Promise<ShoppingOp[]> {
  const turn = queueTurn.then(async () => {
    const before = (await loadLocal<ShoppingOp[]>(OUTBOX_KEY)) ?? []
    const after = change(before)
    if (after !== before) await saveLocal(OUTBOX_KEY, after)
    return after
  })
  queueTurn = turn.catch(() => {})
  return turn
}
const readQueue = () => updateQueue((q) => q)

export async function enqueueOp(op: ShoppingOp): Promise<void> {
  await updateQueue((q) => [...q, op])
}

export async function hasPendingOps(): Promise<boolean> {
  return (await readQueue()).length > 0
}

/** Offline-created rows carry a `tmp-…` client id until they're inserted. */
const isTemp = (id: string) => id.startsWith('tmp-')

/** Rewrite a queued op that referenced a just-inserted temp id. Persisting the
 *  remapped queue means a later op (e.g. toggling an offline-added item) still
 *  resolves correctly even across multiple flush attempts. */
function remapTemp(op: ShoppingOp, tempId: string, realId: string): ShoppingOp {
  if (op.k === 'item.add' && op.store_id === tempId) return { ...op, store_id: realId }
  if (
    (op.k === 'item.toggle' || op.k === 'item.remove' || op.k === 'store.update' || op.k === 'store.remove') &&
    op.id === tempId
  ) {
    return { ...op, id: realId }
  }
  return op
}

let flushing = false

/** Replay queued mutations in order. Stops at the first failure and keeps the
 *  rest, so it's safe to call again (after the next mutation or on reconnect). */
export async function flushShoppingOutbox(): Promise<void> {
  if (flushing) return
  flushing = true
  try {
    let q = await readQueue()
    while (q.length) {
      const op = q[0]
      let mapped: { tempId: string; realId: string } | null = null
      try {
        if (op.k === 'item.add') {
          // A temp store id can only remain if its store.add never synced —
          // fall back to "Anywhere" rather than send a bad foreign key.
          const store_id = op.store_id && isTemp(op.store_id) ? null : op.store_id
          const { data, error } = await supabase
            .from('shopping_items')
            .insert({ label: op.label, added_by: op.added_by, store_id })
            .select('id')
            .single()
          if (error) throw error
          if (data) mapped = { tempId: op.tempId, realId: (data as { id: string }).id }
        } else if (op.k === 'item.toggle') {
          if (!isTemp(op.id)) {
            const { error } = await supabase
              .from('shopping_items')
              .update({ checked: op.checked, checked_at: op.checked ? new Date().toISOString() : null })
              .eq('id', op.id)
            if (error) throw error
          }
        } else if (op.k === 'item.remove') {
          if (!isTemp(op.id)) {
            const { error } = await supabase.from('shopping_items').delete().eq('id', op.id)
            if (error) throw error
          }
        } else if (op.k === 'item.clearChecked') {
          const { error } = await supabase.from('shopping_items').delete().eq('checked', true)
          if (error) throw error
        } else if (op.k === 'store.add') {
          const { data, error } = await supabase
            .from('shopping_stores')
            .insert({ name: op.name, slug: op.slug, color: op.color ?? null })
            .select('id')
            .single()
          if (error) throw error
          if (data) mapped = { tempId: op.tempId, realId: (data as { id: string }).id }
        } else if (op.k === 'store.update') {
          if (!isTemp(op.id)) {
            const { error } = await supabase
              .from('shopping_stores')
              .update({ name: op.name, color: op.color })
              .eq('id', op.id)
            if (error) throw error
          }
        } else if (op.k === 'store.remove') {
          if (!isTemp(op.id)) {
            const { error } = await supabase.from('shopping_stores').delete().eq('id', op.id)
            if (error) throw error
          }
        }
      } catch {
        return // still offline / failed — keep this op and the rest for next time
      }
      // Drop the op just sent from the queue as it is NOW, not from the copy read
      // before the request: anything added meanwhile is behind it and must stay.
      const done = mapped
      q = await updateQueue((now) => {
        const rest = now.slice(1)
        return done ? rest.map((o) => remapTemp(o, done.tempId, done.realId)) : rest
      })
    }
  } finally {
    flushing = false
  }
}

/** Type re-exports so the screen can persist typed snapshots. */
export type { ShoppingItem, ShoppingStore }
