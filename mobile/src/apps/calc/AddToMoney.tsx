// The last step of a split: "Add my share to Money". It doesn't write anything
// by itself — it opens the budget's own new-entry form with the amount, name
// and category filled in, so the person still sees and saves it there. With
// several budgets it asks which one first.
import { useState } from 'react'
import { Alert, View } from 'react-native'
import { router } from 'expo-router'
import { ChevronRight, Wallet } from 'lucide-react-native'

import { FormSheet } from '@/apps/budget/FormSheet'
import { RowIcon } from '@/components/form'
import { GradientBox } from '@/components/home/GradientBox'
import { APP_GRADIENT, budgetLook } from '@/components/home/palette'
import { Pressable } from '@/components/Pressable'
import { Txt } from '@/components/ui'
import { useI18n } from '@/hooks/useI18n'
import { budgetsWithMonths, periodForBudget } from '@/lib/assistant'
import { formatMoney, todayISO } from '@/lib/format'
import type { Budget, Month } from '@/lib/types'
import { fonts, sp, useTheme } from '@/theme/theme'

import { toolCard } from './look'

const LOOK = APP_GRADIENT.budget

export function AddToMoney({ amount }: { amount: number }) {
  const { c } = useTheme()
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [choice, setChoice] = useState<{ budgets: Budget[]; months: Month[] } | null>(null)

  function open(budget: Budget, months: Month[]) {
    setChoice(null)
    const month = periodForBudget(budget, months, todayISO())
    if (!month) {
      Alert.alert(t('ask.noPeriod', { budget: budget.name }))
      return
    }
    router.push({
      pathname: '/budget/[budgetId]/[monthId]',
      params: {
        budgetId: budget.id,
        monthId: month.id,
        add: '1',
        amount: amount.toFixed(2),
        label: t('calc.moneyLabel'),
        category: 'dining',
      },
    })
  }

  async function start() {
    setBusy(true)
    try {
      const { budgets, months } = await budgetsWithMonths()
      if (budgets.length === 0) Alert.alert(t('ask.noBudget'))
      else if (budgets.length === 1) open(budgets[0], months)
      else setChoice({ budgets, months })
    } catch {
      Alert.alert(t('ask.error'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Pressable
        accessibilityRole="button"
        onPress={() => void start()}
        disabled={busy}
        style={({ pressed }) => [
          toolCard(c),
          { flexDirection: 'row', alignItems: 'center', gap: sp.md, paddingHorizontal: sp.md, minHeight: 60, marginTop: sp.md, opacity: busy || pressed ? 0.6 : 1 },
        ]}
      >
        <RowIcon Icon={Wallet} tint={LOOK[1]} />
        <View style={{ flex: 1 }}>
          <Txt style={{ fontFamily: fonts.semibold, fontSize: 15, color: c.text }}>{t('calc.addMyShare')}</Txt>
          <Txt variant="faint">{t('calc.addMyShareSub', { amount: formatMoney(amount) })}</Txt>
        </View>
        <ChevronRight size={18} color={c.textFaint} />
      </Pressable>

      {choice ? (
        <FormSheet
          icon={Wallet}
          colors={LOOK}
          kicker={formatMoney(amount)}
          title={t('ask.whichBudget')}
          titleLines={2}
          onClose={() => setChoice(null)}
          onBackdropPress={() => setChoice(null)}
        >
          <View style={{ gap: sp.sm }}>
            {choice.budgets.map((b) => (
              <Pressable key={b.id} accessibilityRole="button" onPress={() => open(b, choice.months)} style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}>
                <GradientBox colors={budgetLook(b.id).colors} radius={18} style={{ flexDirection: 'row', alignItems: 'center', gap: sp.md, paddingHorizontal: sp.md, height: 58 }}>
                  <Wallet size={20} color="#fff" />
                  <Txt style={{ flex: 1, fontFamily: fonts.display, fontSize: 17, color: '#fff' }} numberOfLines={1}>{b.name}</Txt>
                  <ChevronRight size={18} color="rgba(255,255,255,0.85)" />
                </GradientBox>
              </Pressable>
            ))}
          </View>
        </FormSheet>
      ) : null}
    </>
  )
}
