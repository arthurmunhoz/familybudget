// The family's currency on the server (households.currency, migration 123).
// See lib/currency for how it's used.
import { countryCurrency, setFamilyCurrency } from './currency'
import { supabase } from './supabase'

/** Read it. A family without one gets the OWNER's country saved as its
 *  currency, so every phone of the family agrees from then on. Offline, or on a
 *  server without the column, the phone keeps what it has. */
export async function syncFamilyCurrency(household: string, isOwner: boolean, stale: () => boolean): Promise<void> {
  const { data, error } = await supabase.from('households').select('currency').eq('id', household).maybeSingle()
  if (error || !data || stale()) return
  let code = (data as { currency: string | null }).currency
  if (!code && isOwner) {
    const mine = countryCurrency()
    // `is null` again on the write: never over a choice made meanwhile.
    const { data: saved } = await supabase
      .from('households')
      .update({ currency: mine })
      .eq('id', household)
      .is('currency', null)
      .select('id')
    if (stale()) return
    if (saved?.length) code = mine
  }
  setFamilyCurrency(code)
}

/** Change it for everyone. Only the owner may (RLS): for anyone else no row
 *  matches, which counts as refused. */
export async function saveFamilyCurrency(household: string, code: string): Promise<void> {
  const { data, error } = await supabase.from('households').update({ currency: code }).eq('id', household).select('id')
  if (error) throw error
  if (!data?.length) throw new Error('not owner')
  setFamilyCurrency(code)
}
