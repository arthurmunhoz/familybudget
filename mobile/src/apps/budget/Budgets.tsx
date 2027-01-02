// Money — the module's home. Each budget renders as a bold gradient card
// (2026-11 "Comando" restyle — each budget keeps one gradient, `budgetLook`,
// on every Money screen, so two budgets read as two things): the name + a details chevron on top (opens the
// budget's period history), then one period's overview — the balance large,
// an in-card period dropdown, received/spent as two translucent chips with a
// bar each, and a white "＋ New entry" button that deep-links into that period
// with the form open (the camera next to it opens the receipt scan). The
// dropdown switches which period the card previews. RN app.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Dimensions,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type ViewInstance,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import Svg, { Defs, LinearGradient as SvgLinearGradient, Rect, Stop } from 'react-native-svg'
import { router, useFocusEffect } from 'expo-router'
import { CalendarDays, CalendarRange, Camera, Check, ChevronDown, ChevronRight, Lock, Plus, Sun, X } from 'lucide-react-native'

import { AppHeader, EmptyState, Loader, NewItemButton, Txt } from '@/components/ui'
import { RoofExamples } from '@/components/RoofExamples'
import { GradientBox } from '@/components/home/GradientBox'
import { APP_GRADIENT, BUDGET_GRADIENTS, budgetLook } from '@/components/home/palette'
import { AnimatedLock } from '@/components/AnimatedLock'
import { Toggle } from '@/components/Toggle'
import { Pressable as SafePressable } from '@/components/Pressable'
import { useBottomGap } from '@/hooks/useBottomGap'
import { useScreenCorner } from '@/hooks/useScreenCorner'
import { useSheetLift } from '@/hooks/useSheetLift'
import { StatChip } from './StatChip'
import { BudgetIconPicker } from './BudgetIconPicker'
import { budgetIcon } from './budgetIcons'
import { useCachedQuery } from '@/hooks/useCachedQuery'
import { useI18n } from '@/hooks/useI18n'
import { useToday } from '@/hooks/useToday'
import { track } from '@/lib/analytics'
import { usePlus } from '@/lib/plus'
import type { TKey } from '@/lib/i18n'
import { supabase } from '@/lib/supabase'
import { syncBudgetWidget, type BudgetWidgetItem } from '@/lib/widget'
import { BudgetAccessSheet } from './BudgetAccessSheet'
import { currencySymbol, formatMoney, periodEndISO, periodLabel } from '@/lib/format'
import type { Budget, Entry, Month, Period } from '@/lib/types'
import { fonts, radius, sp, useTheme } from '@/theme/theme'

const PERIODS: Period[] = ['monthly', 'weekly', 'daily']

type EntryLite = Pick<Entry, 'month_id' | 'type' | 'amount' | 'entry_date'>

interface MonthStat {
  income: number
  spent: number
  balance: number
  /** Balance once all future-dated entries land; only meaningful if hasUpcoming. */
  expected: number
  hasUpcoming: boolean
}

export default function Budgets() {
  const { c } = useTheme()
  const { t } = useI18n()
  const { isPlus, isFree } = usePlus()

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [period, setPeriod] = useState<Period>('monthly')
  const [icon, setIcon] = useState('💰')
  const [isPrivate, setIsPrivate] = useState(false)
  const [saving, setSaving] = useState(false)
  // Which private budget's "who can view" sheet is open.
  const [accessFor, setAccessFor] = useState<Budget | null>(null)

  type HomeData = { budgets: Budget[]; months: Month[]; entries: EntryLite[] }
  // One cached query for the whole home: cards render instantly on return with
  // live balances, then revalidate quietly.
  const {
    data = { budgets: [], months: [], entries: [] },
    loading,
    revalidate: load,
  } = useCachedQuery<HomeData>('budgets:home', async () => {
    const [b, m, e] = await Promise.all([
      supabase.from('budgets').select('*').order('created_at'),
      supabase.from('months').select('*').order('start_date', { ascending: false }),
      supabase.from('entries').select('month_id, type, amount, entry_date'),
    ])
    return {
      budgets: (b.data as Budget[]) ?? [],
      months: (m.data as Month[]) ?? [],
      entries: (e.data as EntryLite[]) ?? [],
    }
  })
  const { budgets, months, entries } = data
  // Decides which period is "current" and splits entries into spent-so-far vs
  // still-coming. A date read once at render froze that split on whatever day
  // the app was last used, so a period that had since ended still showed as the
  // current one. See useToday.
  const today = useToday()

  // Refetch whenever this screen comes back into focus. useCachedQuery only
  // fetches on MOUNT, and expo-router keeps the previous screen mounted while a
  // new one is pushed — so returning from Months after deleting/renaming a
  // budget showed the stale cached list forever. Same pattern as TodaySection.
  useFocusEffect(
    useCallback(() => {
      void load()
    }, [load]),
  )

  // Per-month stats (for whichever period a card previews) + each budget's own
  // periods (newest-first) and the default one to show (current, else latest).
  const { statsById, byBudget } = useMemo(() => {
    const byMonth = new Map<string, EntryLite[]>()
    for (const e of entries) {
      const list = byMonth.get(e.month_id)
      if (list) list.push(e)
      else byMonth.set(e.month_id, [e])
    }
    const statsById = new Map<string, MonthStat>()
    const byBudget = new Map<string, { months: Month[]; defaultId: string | null }>()
    for (const b of budgets) {
      const own = months.filter((m) => m.budget_id === b.id) // already newest-first
      let defaultId: string | null = null
      for (const m of own) {
        let income = 0
        let spent = 0
        let comingIn = 0
        let due = 0
        for (const e of byMonth.get(m.id) ?? []) {
          const amount = Number(e.amount)
          if (e.entry_date > today) {
            if (e.type === 'income') comingIn += amount
            else due += amount
          } else if (e.type === 'income') income += amount
          else spent += amount
        }
        const end = periodEndISO(b.period, m.start_date)
        const isCurrent = m.start_date <= today && today <= end
        if (isCurrent && !defaultId) defaultId = m.id
        const balance = income - spent
        statsById.set(m.id, {
          income,
          spent,
          balance,
          expected: balance + comingIn - due,
          hasUpcoming: comingIn > 0 || due > 0,
        })
      }
      byBudget.set(b.id, { months: own, defaultId: defaultId ?? own[0]?.id ?? null })
    }
    return { statsById, byBudget }
  }, [budgets, months, entries, today])

  // Feed the Home-Screen budget widget: each budget's current-period summary.
  useEffect(() => {
    if (loading) return
    const items: BudgetWidgetItem[] = budgets.map((b) => {
      const defaultId = byBudget.get(b.id)?.defaultId ?? null
      const stat = defaultId ? statsById.get(defaultId) : undefined
      return {
        id: b.id,
        monthId: defaultId,
        name: b.name,
        period: b.period,
        balance: stat?.balance ?? 0,
        income: stat?.income ?? 0,
        spent: stat?.spent ?? 0,
        currency: currencySymbol(),
      }
    })
    syncBudgetWidget(items)
  }, [loading, budgets, byBudget, statsById])

  // Free households may keep only one budget; Plus is unlimited. Keyed on
  // isFree, NOT !isPlus: the entitlement resolves asynchronously, so `!isPlus`
  // is briefly true for a PAYING user — which would badge the button and, worse,
  // push them to the paywall on tap. While the plan is still unknown we stay
  // permissive; the DB trigger is the real limit and create() already routes to
  // the paywall on free_plan_budget_limit, so a free user still lands right.
  const overFreeLimit = isFree && budgets.length >= 1
  const canCreateBudget = !overFreeLimit

  function startCreate() {
    if (!canCreateBudget) {
      router.push('/paywall')
      return
    }
    setName('')
    setIcon('💰')
    setPeriod('monthly')
    setIsPrivate(false)
    setCreateOpen(true)
  }

  async function create() {
    const trimmed = name.trim()
    if (!trimmed) return
    setSaving(true)
    // owner_email + household_id are stamped by column defaults; visibility is
    // only sent when private so a non-Plus insert stays byte-identical to before.
    const { error } = await supabase
      .from('budgets')
      .insert({ name: trimmed, period, ...(icon !== '💰' ? { icon } : {}), ...(isPrivate ? { visibility: 'private' as const } : {}) })
    setSaving(false)
    setCreateOpen(false)
    if (error) {
      // Backstop for the server-side free-plan limit (client already gates it).
      if (error.message.includes('free_plan_budget_limit')) router.push('/paywall')
      return
    }
    track('budget.created', { name: trimmed, period, private: isPrivate })
    setName('')
    setPeriod('monthly')
    load()
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top', 'left', 'right']}>
      <View style={{ paddingHorizontal: sp.lg }}>
        <AppHeader
          title={t('app.budget.name')}
          right={<RoofExamples variant="pill" examples={['roofEx.money.5', 'roofEx.money.1', 'roofEx.money.2', 'roofEx.money.3', 'roofEx.money.4']} />}
        />
      </View>

      {loading ? (
        <Loader />
      ) : budgets.length === 0 ? (
        <EmptyState title={t('budget.empty')} subtitle={t('budget.emptyHint')} />
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: sp.lg, paddingBottom: sp.md, gap: sp.md }}
        >
          {budgets.map((b) => {
            const info = byBudget.get(b.id)
            return (
              <BudgetCard
                key={b.id}
                look={budgetLook(b.id)}
                budget={b}
                months={info?.months ?? []}
                defaultId={info?.defaultId ?? null}
                statsById={statsById}
                onAccess={() => setAccessFor(b)}
              />
            )
          })}
        </ScrollView>
      )}

      {/* bottom action bar — a minimalist full-width strip: just a hairline
          divider + centered accent label, so creating a budget (a rare action)
          stays quiet but has a big, easy tap target. */}
      {/* Bottom action in NORMAL flow — the branch above is flex:1, so this
          stays pinned to the bottom and the list ends AT it, never under it. */}
      {/* Sparkles when a free household has used its one budget — the gate is
          visible before the tap, not a surprise paywall after it. */}
      <NewItemButton
        label={t('budget.new')}
        onPress={startCreate}
        disabled={loading}
        plus={overFreeLimit}
        colors={APP_GRADIENT.budget}
      />

      {createOpen && (
        <NewBudgetSheet
          name={name}
          onName={setName}
          period={period}
          onPeriod={setPeriod}
          icon={icon}
          onIcon={setIcon}
          isPrivate={isPrivate}
          onPrivate={setIsPrivate}
          showPrivate={isPlus}
          saving={saving}
          onCreate={create}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {accessFor ? (
        <BudgetAccessSheet budget={accessFor} onClose={() => setAccessFor(null)} />
      ) : null}
    </SafeAreaView>
  )
}

/** The "New budget" sheet (2026-11, the editors' look): the budget's NAME
 *  leads, typed in place and large beside a Money-green tile; how entries
 *  are grouped is three equal tiles (month / week / day) with an icon each;
 *  Plus members get the private switch as one row; Create is docked in the
 *  Money gradient, following the screen's curve. */
function NewBudgetSheet({
  name,
  onName,
  icon,
  onIcon,
  period,
  onPeriod,
  isPrivate,
  onPrivate,
  showPrivate,
  saving,
  onCreate,
  onClose,
}: {
  name: string
  onName: (v: string) => void
  icon: string
  onIcon: (v: string) => void
  period: Period
  onPeriod: (p: Period) => void
  isPrivate: boolean
  onPrivate: (v: boolean) => void
  showPrivate: boolean
  saving: boolean
  onCreate: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { c, dark } = useTheme()
  const bottomGap = useBottomGap(sp.xs)
  const corner = useScreenCorner()
  const { lift, room, clearOfBars, onRootLayout, kb } = useSheetLift()
  // Floating above the keyboard → a plain pill (see TintButton).
  const bottomR = kb > 0 ? 27 : (corner?.radius ?? radius.md)
  const green = APP_GRADIENT.budget as [string, string]
  const tint = green[1]
  const soft = tint + (dark ? '2E' : '1A')
  const PERIOD_ICON: Record<Period, typeof CalendarDays> = { monthly: CalendarDays, weekly: CalendarRange, daily: Sun }
  const can = !!name.trim() && !saving
  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' }} onLayout={onRootLayout}>
        <Pressable style={{ flex: 1 }} onPress={() => Keyboard.dismiss()} accessible={false} />
        <View
          style={{
            backgroundColor: c.sheet,
            borderTopLeftRadius: 28,
            borderTopRightRadius: 28,
            paddingTop: sp.lg,
            maxHeight: room * 0.94,
            marginBottom: lift,
          }}
        >
          {/* the name, large and typed in place */}
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: sp.md, paddingHorizontal: sp.lg, paddingBottom: sp.lg }}>
            <View style={{ width: 56, height: 56, borderRadius: 18, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center' }}>
              <Txt style={{ fontSize: 28 }}>{icon}</Txt>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Txt style={{ fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 1.1, textTransform: 'uppercase', color: c.textMuted }}>
                {t('budget.newTitle')}
              </Txt>
              <TextInput
                value={name}
                onChangeText={onName}
                placeholder={t('budget.namePlaceholderShort')}
                placeholderTextColor={c.textFaint}
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => can && onCreate()}
                accessibilityLabel={t('budget.nameLabel' as TKey)}
                style={{ fontFamily: fonts.display, fontSize: 26, lineHeight: 31, color: c.text, padding: 0, marginTop: 2 }}
              />
            </View>
            <Pressable
              onPress={onClose}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center' }}
            >
              <X size={16} color={c.textMuted} />
            </Pressable>
          </View>

          <View style={{ paddingHorizontal: sp.lg, gap: sp.lg, paddingBottom: sp.lg }}>
            {/* the budget's icon (migration 108) */}
            <View>
              <Txt style={{ fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 1.1, textTransform: 'uppercase', color: c.textMuted, marginBottom: sp.sm }}>
                {t('budget.icon')}
              </Txt>
              <BudgetIconPicker value={icon} onChange={onIcon} tint={green[1]} />
            </View>
            {/* grouping: three equal tiles */}
            <View>
              <Txt style={{ fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 1.1, textTransform: 'uppercase', color: c.textMuted, marginBottom: sp.sm }}>
                {t('budget.groupedBy')}
              </Txt>
              <View style={{ flexDirection: 'row', gap: sp.sm }}>
                {PERIODS.map((p) => {
                  const on = p === period
                  const Icon = PERIOD_ICON[p]
                  return (
                    <Pressable
                      key={p}
                      onPress={() => onPeriod(p)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: on }}
                      style={({ pressed }) => ({
                        flex: 1,
                        height: 76,
                        borderRadius: 18,
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        // Selected = a soft green wash + green outline; the rest
                        // stay neutral (solid green tiles read far too loud).
                        backgroundColor: on ? soft : c.card,
                        borderWidth: on ? 1.5 : StyleSheet.hairlineWidth,
                        borderColor: on ? tint : c.border,
                        opacity: pressed ? 0.75 : 1,
                      })}
                    >
                      <Icon size={20} color={on ? tint : c.textMuted} />
                      <Txt style={{ fontFamily: fonts.semibold, fontSize: 14, color: on ? tint : c.text }}>
                        {t(`budget.${p}` as TKey)}
                      </Txt>
                    </Pressable>
                  )
                })}
              </View>
            </View>

            {showPrivate ? (
              // The whole row flips it (as ToggleRow does): a tap aimed at the
              // small native switch could miss it.
              <Pressable
                onPress={() => onPrivate(!isPrivate)}
                accessibilityRole="switch"
                accessibilityState={{ checked: isPrivate }}
                accessibilityLabel={t('budget.private')}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: sp.md,
                  padding: sp.md,
                  borderRadius: 22,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: c.border,
                  backgroundColor: c.card,
                }}
              >
                <View style={{ width: 38, height: 38, borderRadius: 12, backgroundColor: isPrivate ? soft : c.surface, alignItems: 'center', justifyContent: 'center' }}>
                  <AnimatedLock locked={isPrivate} color={isPrivate ? tint : c.textMuted} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt style={{ fontFamily: fonts.semibold, fontSize: 15, color: c.text }}>{t('budget.private')}</Txt>
                  <Txt variant="faint" style={{ fontSize: 12.5 }}>
                    {t('budget.privateHint')}
                  </Txt>
                </View>
                <Toggle tint={tint} value={isPrivate} onValueChange={onPrivate} />
              </Pressable>
            ) : null}
          </View>

          {/* Create — docked, in the Money gradient */}
          <View style={{ paddingHorizontal: sp.lg, paddingTop: sp.xs, paddingBottom: clearOfBars ? sp.md : bottomGap }}>
            <SafePressable
              onPress={onCreate}
              disabled={!can}
              accessibilityRole="button"
              style={({ pressed }) => ({ opacity: !name.trim() ? 0.45 : pressed || saving ? 0.8 : 1 })}
            >
              <GradientBox
                colors={green}
                radius={kb > 0 ? 27 : radius.md}
                style={{
                  height: 54,
                  borderBottomLeftRadius: bottomR,
                  borderBottomRightRadius: bottomR,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}
              >
                {saving ? <ActivityIndicator color="#fff" /> : <Plus size={18} color="#fff" strokeWidth={2.6} />}
                <Txt style={{ fontFamily: fonts.semibold, fontSize: 16, color: '#fff' }}>{t('budget.createBudget')}</Txt>
              </GradientBox>
            </SafePressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}

function BudgetCard({
  budget: b,
  look,
  months,
  defaultId,
  statsById,
  onAccess,
}: {
  budget: Budget
  look: (typeof BUDGET_GRADIENTS)[number]
  months: Month[]
  defaultId: string | null
  statsById: Map<string, MonthStat>
  onAccess: () => void
}) {
  const { t } = useI18n()
  const { c, dark } = useTheme()

  // Which period this card previews. Defaults to current/latest; resets if the
  // selected one disappears after a revalidate.
  const [selectedId, setSelectedId] = useState<string | null>(defaultId)
  useEffect(() => {
    if (!selectedId || !months.some((m) => m.id === selectedId)) setSelectedId(defaultId)
  }, [defaultId, months, selectedId])

  const selected = months.find((m) => m.id === selectedId) ?? null
  const stats = selected ? statsById.get(selected.id) : undefined
  const { income = 0, spent = 0, balance = 0, expected = 0, hasUpcoming = false } = stats ?? {}
  const barMax = Math.max(income, spent, 1)

  const openHistory = () => router.push(`/budget/${b.id}`)
  const openPeriod = () => selected && router.push(`/budget/${b.id}/${selected.id}`)

  // Lighter (owner, 2026-11-13: "too heavy with colour"): a plain card with
  // the budget's gradient kept to its icon tile, a soft wash at the top and
  // the New entry button — the numbers carry the card, not the paint.
  const tint = look.colors[1]
  return (
    <View style={[s.card, { backgroundColor: Platform.OS === 'android' ? c.sheet : c.card, borderColor: c.border }]}>
      {/* Sized in points, not %: a percentage canvas kept its first size and
          stopped short of the card's right edge. The card clips the excess. */}
      <Svg style={s.wash} width={1400} height={170} pointerEvents="none">
        <Defs>
          <SvgLinearGradient id={`bw${b.id}`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={tint} stopOpacity={dark ? 0.22 : 0.13} />
            <Stop offset="1" stopColor={tint} stopOpacity={0} />
          </SvgLinearGradient>
        </Defs>
        <Rect width={1400} height={170} fill={`url(#bw${b.id})`} />
      </Svg>
      {/* title row: icon + budget name (+ private chip) + details chevron */}
      <Pressable onPress={openHistory} style={{ flexDirection: 'row', alignItems: 'center', gap: sp.md }}>
        <View style={[s.tile, { backgroundColor: c.surface }]}>
          <Txt style={{ fontSize: 19 }}>{budgetIcon(b)}</Txt>
        </View>
        <Txt style={{ flex: 1, minWidth: 0, fontFamily: fonts.display, fontSize: 20, color: c.text }} numberOfLines={1}>
          {b.name}
        </Txt>
        {/* Private budgets say so, and the chip IS the way in to the access
            list. Household budgets show nothing — they're unchanged. */}
        {b.visibility === 'private' ? (
          <Pressable
            onPress={onAccess}
            accessibilityRole="button"
            hitSlop={6}
            style={({ pressed }) => [s.glassChip, { backgroundColor: tint + '1F', opacity: pressed ? 0.7 : 1 }]}
          >
            <Lock size={12} color={tint} />
            <Txt style={{ color: tint, fontFamily: fonts.semibold, fontSize: 11 }}>{t('budget.whoCanView')}</Txt>
          </Pressable>
        ) : null}
        <ChevronRight size={22} color={c.textFaint} />
      </Pressable>
      {/* A faint rule under the title: the title row is its own tap target
          (the budget's page), apart from the balance below (owner, 2026-11-13). */}
      <View style={{ height: StyleSheet.hairlineWidth, marginTop: -2, backgroundColor: c.border }} />

      {selected ? (
        <>
          {/* balance (left, big) + period dropdown (right) */}
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: sp.sm }}>
            <Pressable onPress={openPeriod} style={{ flex: 1, minWidth: 0 }}>
              <Txt style={{ fontSize: 13, color: c.textMuted }}>{t('chart.currentBalance')}</Txt>
              {/* Size from the length, not adjustsFontSizeToFit: iOS sometimes
                  measured it before layout and drew the balance tiny. */}
              <Txt
                numberOfLines={1}
                style={{
                  fontSize: balanceSize(formatMoney(balance)),
                  lineHeight: 44,
                  fontFamily: fonts.display,
                  color: c.text,
                  fontVariant: ['tabular-nums'],
                  letterSpacing: -0.6,
                }}
              >
                {formatMoney(balance)}
              </Txt>
            </Pressable>
            <PeriodDropdown
              tint={tint}
              value={selected.id}
              options={months.map((m) => ({ id: m.id, label: periodLabel(b.period, m.start_date) }))}
              onChange={setSelectedId}
            />
          </View>

          {hasUpcoming && (
            <Txt style={{ fontSize: 12.5, color: c.textMuted, marginTop: -8 }}>
              {t('home.withUpcoming')}{' '}
              <Txt style={{ fontSize: 12.5, fontFamily: fonts.semibold, fontVariant: ['tabular-nums'], color: c.text }}>
                {formatMoney(expected)}
              </Txt>
            </Txt>
          )}

          {/* received / spent */}
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <StatChip label={t('chart.received')} value={income} max={barMax} up onCard />
            <StatChip label={t('chart.spent')} value={spent} max={barMax} onCard />
          </View>

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('detail.scanAria')}
              onPress={() => selected && router.push(`/budget/${b.id}/${selected.id}?scan=1`)}
              style={({ pressed }) => [s.camera, { backgroundColor: tint + '1A', opacity: pressed ? 0.75 : 1 }]}
            >
              <Camera size={21} color={tint} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => selected && router.push(`/budget/${b.id}/${selected.id}?add=1`)}
              style={({ pressed }) => ({ flex: 1, opacity: pressed ? 0.85 : 1 })}
            >
              {/* Neutral dark (owner, 2026-11-13): enough coloured buttons on
                  this screen already. */}
              <View style={[s.newEntry, { borderRadius: 16, backgroundColor: dark ? '#E9E9EC' : '#2A2A30' }]}>
                <Txt style={{ color: dark ? '#17171A' : '#fff', fontFamily: fonts.semibold, fontSize: 15 }}>{t('detail.newEntry')}</Txt>
              </View>
            </Pressable>
          </View>
        </>
      ) : (
        <Pressable onPress={openHistory}>
          <Txt style={{ fontSize: 14, color: c.textMuted }}>{t('home.noneYet')}</Txt>
        </Pressable>
      )}
    </View>
  )
}

/** The balance's font size by its length (fits beside the period pill). */
function balanceSize(text: string): number {
  return text.length > 13 ? 28 : text.length > 11 ? 32 : 38
}

/** In-card period picker: a pill that opens a dropdown of the budget's periods,
 *  anchored below the pill (measured in-window so it never clips the card). */
function PeriodDropdown({
  value,
  options,
  onChange,
  onColor,
  tint,
}: {
  value: string
  options: { id: string; label: string }[]
  onChange: (id: string) => void
  /** Sitting on a gradient card: translucent white pill, white text. */
  onColor?: boolean
  /** The budget's colour for the pill on a plain card. */
  tint?: string
}) {
  const { c } = useTheme()
  const ref = useRef<ViewInstance>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ top: 0, right: 0 })
  const winW = Dimensions.get('window').width
  const current = options.find((o) => o.id === value)

  const openMenu = () => {
    ref.current?.measureInWindow((x, y, w, h) => {
      setPos({ top: y + h + 6, right: Math.max(8, winW - (x + w)) })
      setOpen(true)
    })
  }

  return (
    <>
      <Pressable
        ref={ref}
        onPress={openMenu}
        hitSlop={6}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 3,
          backgroundColor: onColor ? 'rgba(255,255,255,0.2)' : tint ? tint + '1C' : c.accentSoft,
          borderRadius: radius.pill,
          paddingHorizontal: 12,
          paddingVertical: 6,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Txt style={{ fontSize: 12, fontFamily: fonts.semibold, color: onColor ? '#fff' : (tint ?? c.accent) }}>
          {current?.label ?? ''}
        </Txt>
        <ChevronDown size={12} color={onColor ? '#fff' : (tint ?? c.accent)} strokeWidth={2.5} />
      </Pressable>

      <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={{ flex: 1 }} onPress={() => setOpen(false)}>
          <View
            style={{
              position: 'absolute',
              top: pos.top,
              right: pos.right,
              minWidth: 180,
              maxHeight: 280,
              backgroundColor: c.sheet,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: c.border,
              overflow: 'hidden',
              shadowColor: '#000',
              shadowOpacity: 0.15,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 6 },
              elevation: 8,
            }}
          >
            <ScrollView>
              {options.map((o) => {
                const active = o.id === value
                return (
                  <Pressable
                    key={o.id}
                    onPress={() => {
                      onChange(o.id)
                      setOpen(false)
                    }}
                    style={({ pressed }) => ({
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: sp.md,
                      paddingHorizontal: sp.md,
                      paddingVertical: 12,
                      backgroundColor: pressed ? c.surface : 'transparent',
                    })}
                  >
                    <Txt style={{ fontFamily: active ? fonts.semibold : fonts.body, color: active ? c.accent : c.text }}>
                      {o.label}
                    </Txt>
                    {active ? <Check size={16} color={c.accent} /> : null}
                  </Pressable>
                )
              })}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
    </>
  )
}

const s = StyleSheet.create({
  glassChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.2)',
  },
  camera: {
    width: 52,
    height: 50,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  newEntry: { height: 50, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: 28, borderWidth: StyleSheet.hairlineWidth, padding: 18, gap: 14, overflow: 'hidden' },
  wash: { position: 'absolute', top: 0, left: 0, right: 0, height: 170 },
  tile: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
})
