import { useLocalSearchParams } from 'expo-router';

import MonthDetail from '@/apps/budget/MonthDetail';

export default function MonthDetailScreen() {
  const { monthId, add, scan, entry, amount, label, category } = useLocalSearchParams<{
    monthId: string;
    add?: string;
    scan?: string;
    /** Open this entry's form on arrival (?entry=<id>, e.g. from a member's Today). */
    entry?: string;
    /** With ?add=1: what the new entry starts with (a split bill's share). */
    amount?: string;
    label?: string;
    category?: string;
  }>();
  const value = Number(amount);
  const initialEntry = value > 0 ? { amount: value, label, category } : undefined;
  return <MonthDetail monthId={monthId} autoAdd={add === '1'} autoScan={scan === '1'} openEntryId={entry} initialEntry={initialEntry} />;
}
