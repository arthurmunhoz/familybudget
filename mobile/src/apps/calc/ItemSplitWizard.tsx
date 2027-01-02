// Split a bill by item — a guided flow around the photo scan (One Roof Plus):
//   intro (what's about to happen) → camera → processing → who's splitting →
//   who had what → tax & tip → summary (editable, shareable).
// The bill's lines come only from the scan (see billScan.ts); the wizard
// assigns them, it never edits them.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Share, StyleSheet, TextInput, View } from 'react-native'
import { Image } from 'expo-image'
import { router } from 'expo-router'
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated'
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Images,
  ReceiptText,
  Share2,
  Sparkles,
  Sun,
  TriangleAlert,
  UserPlus,
  UsersRound,
  HandCoins,
  X,
} from 'lucide-react-native'
import { ActivityIndicator } from 'react-native'

import { RowIcon } from '@/components/form'
import { GradientBox } from '@/components/home/GradientBox'
import { Pressable } from '@/components/Pressable'
import { Card, Txt } from '@/components/ui'
import { useI18n } from '@/hooks/useI18n'
import { useAuth } from '@/lib/auth'
import { deviceCurrency } from '@/lib/currency'
import { formatMoneyIn } from '@/lib/format'
import { usePlus } from '@/lib/plus'
import { fonts, radius, sp, useTheme } from '@/theme/theme'

import { AddToMoney } from './AddToMoney'
import { pickBillPhoto, scanBill, ScanError, type ScannedBill } from './billScan'
import { TOOL_LOOK, toolCard } from './look'
import { ChoiceChip, SectionLabel, ToolHeroArt } from './ToolHead'
import { Avatar, colorFor, firstName } from './shared'
import { itemSplit, startingTip, wholePct, type PersonShare, type SplitItem, type Tip } from './splitMath'
import { EditRow, HeroLine, ResultHero, TipGrid } from './steps'
import { StepTitle, WizardScreen } from './wizard'

type Stage = 'intro' | 'scan' | 'people' | 'assign' | 'extras' | 'summary'
const ORDER: Stage[] = ['intro', 'scan', 'people', 'assign', 'extras', 'summary']
const STEPS = 5
const progressIndex = (s: Stage) => Math.max(0, ORDER.indexOf(s) - 1)
const LOOK = TOOL_LOOK.items
const TINT = LOOK.tint
type Money = (n: number) => string

type ScanState =
  | { phase: 'working'; uri: string }
  | { phase: 'done'; uri: string; count: number }
  | { phase: 'error'; uri: string; reason: ScanError['reason']; message?: string }

export function ItemSplitWizard() {
  const { c } = useTheme()
  const { t } = useI18n()
  const { isFree } = usePlus()
  const { profile, profiles } = useAuth()

  const [stage, setStage] = useState<Stage>('intro')
  const [dir, setDir] = useState<1 | -1>(1)
  const [editing, setEditing] = useState(false)

  const [scan, setScan] = useState<ScanState | null>(null)
  const [items, setItems] = useState<SplitItem[]>([])
  const [tax, setTax] = useState(0)
  const [billTip, setBillTip] = useState(0)
  // The bill's own currency: a Brazilian bill reads in R$ on any phone.
  const [currency, setCurrency] = useState<string | null>(null)
  const money: Money = (n) => formatMoneyIn(n, currency)
  // The bill already charges a tip: the step says so, and only opens the
  // options when asked (the 10% is optional in Brazil).
  const [changeTip, setChangeTip] = useState(false)
  const [tip, setTip] = useState<Tip>({ kind: 'pct', pct: 20 })
  const [people, setPeople] = useState<string[]>([])
  const [nameInput, setNameInput] = useState('')
  const abort = useRef<AbortController | null>(null)

  const go = useCallback((to: Stage) => {
    setDir(ORDER.indexOf(to) >= ORDER.indexOf(stage) ? 1 : -1)
    setStage(to)
  }, [stage])

  useEffect(() => () => abort.current?.abort(), [])

  const exit = useCallback(() => (router.canGoBack() ? router.back() : router.replace('/calc')), [])

  async function capture(fromCamera: boolean) {
    const picked = await pickBillPhoto(fromCamera)
    if (picked === 'denied') {
      Alert.alert(t(fromCamera ? 'bill.cameraDenied' : 'bill.libraryDenied'))
      return
    }
    if (!picked) return
    void runScan(picked)
  }

  async function runScan(uri: string) {
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setScan({ phase: 'working', uri })
    go('scan')
    try {
      const bill: ScannedBill = await scanBill(uri, ctl.signal)
      if (ctl.signal.aborted) return
      setItems(bill.items)
      setTax(bill.tax)
      setBillTip(bill.tip)
      setCurrency(bill.currency)
      setTip(startingTip(bill.tip, bill.currency))
      setChangeTip(false)
      // A fresh bill keeps the people but nobody has claimed anything yet.
      setScan({ phase: 'done', uri, count: bill.items.length })
      setTimeout(() => {
        if (ctl.signal.aborted) return
        setDir(1)
        setStage('people')
      }, 900)
    } catch (err) {
      if (ctl.signal.aborted) return
      const reason = err instanceof ScanError ? err.reason : 'failed'
      const message = err instanceof ScanError && err.reason === 'monthly_cap' ? err.message : undefined
      setScan({ phase: 'error', uri, reason, message })
    }
  }

  const onBack = useCallback(() => {
    if (stage === 'intro' || stage === 'summary') return exit()
    if (stage === 'scan') {
      abort.current?.abort()
      setDir(-1)
      setStage('intro')
      return
    }
    if (editing) {
      setEditing(false)
      setDir(-1)
      setStage('summary')
      return
    }
    // Walking back from "who's splitting" lands on the intro, not the
    // processing screen — there's nothing to do there any more.
    const prev = stage === 'people' ? 'intro' : ORDER[ORDER.indexOf(stage) - 1]
    setDir(-1)
    setStage(prev)
  }, [stage, editing, exit])

  const next = (to: Stage) => {
    if (editing) {
      setEditing(false)
      go('summary')
    } else go(to)
  }
  const edit = (to: Stage) => {
    setEditing(true)
    go(to)
  }
  const cta = editing ? t('calc.updateSummary') : t('calc.continue')

  // ── people helpers ──────────────────────────────────────────────────────
  const memberNames = profiles
    .map((p) => p.display_name?.trim() || p.email)
    .filter((n): n is string => !!n)
  const suggestions = memberNames.filter((n) => !people.includes(n))

  function addPerson(name: string) {
    const n = name.trim()
    if (!n) return
    setPeople((p) => (p.includes(n) ? p : [...p, n]))
    setNameInput('')
  }
  function removePerson(name: string) {
    setPeople((p) => p.filter((x) => x !== name))
    setItems((its) => its.map((it) => ({ ...it, people: it.people.filter((x) => x !== name) })))
  }
  function toggle(id: string, name: string) {
    setItems((its) =>
      its.map((it) =>
        it.id !== id
          ? it
          : { ...it, people: it.people.includes(name) ? it.people.filter((x) => x !== name) : [...it.people, name] },
      ),
    )
  }
  function shareAll(id: string) {
    setItems((its) =>
      its.map((it) =>
        it.id !== id ? it : { ...it, people: it.people.length === people.length ? [] : [...people] },
      ),
    )
  }
  const removeItem = (id: string) => setItems((its) => its.filter((it) => it.id !== id))

  const result = itemSplit(items, people, tax, tip)

  // ── Plus gate (deep links land here too) ───────────────────────────────
  if (isFree) {
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={0}
        onBack={exit}
        hideProgress
        primary={{ label: t('settings.getPlus'), onPress: () => router.push('/paywall') }}
      >
        <View style={{ alignSelf: 'center', marginTop: sp.sm }}>
          <ToolHeroArt kind="items" size={128} />
        </View>
        <StepTitle title={t('calc.plusByItem')} hint={t('calc.plusByItemHint')} />
      </WizardScreen>
    )
  }

  if (stage === 'intro') {
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={0}
        direction={dir}
        onBack={onBack}
        primary={{ label: t('bill.openCamera'), onPress: () => void capture(true), icon: <Camera size={18} color="#fff" /> }}
        secondary={{ label: t('bill.scanLibrary'), onPress: () => void capture(false), icon: <Images size={17} color={TINT} /> }}
      >
        <IntroStep />
      </WizardScreen>
    )
  }

  if (stage === 'scan' && scan) {
    const failed = scan.phase === 'error'
    const capped = failed && scan.reason === 'monthly_cap'
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={0}
        direction={dir}
        onBack={onBack}
        primary={
          capped
            ? { label: t('settings.getPlus'), onPress: () => router.push('/paywall') }
            : failed
              ? { label: t('bill.retakePhoto'), onPress: () => void capture(true) }
              : undefined
        }
        secondary={failed && !capped ? { label: t('bill.scanLibrary'), onPress: () => void capture(false) } : undefined}
      >
        {/* keyed by the photo: a re-scan starts its paced stages over */}
        <ScanningStep key={scan.uri} scan={scan} />
      </WizardScreen>
    )
  }

  if (stage === 'people') {
    const pending = nameInput.trim()
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={progressIndex('people')}
        direction={dir}
        onBack={onBack}
        primary={{
          label: cta,
          disabled: people.length === 0 && !pending,
          onPress: () => {
            if (pending) addPerson(pending)
            next('assign')
          },
        }}
      >
        <StepTitle step={2} steps={STEPS} title={t('bill.people')} hint={t('bill.peopleHint')} />
        <FoundBanner count={items.length} subtotal={result.subtotal} money={money} />
        <PeopleStep
          people={people}
          suggestions={suggestions}
          nameInput={nameInput}
          onNameInput={setNameInput}
          onAdd={addPerson}
          onRemove={removePerson}
        />
      </WizardScreen>
    )
  }

  if (stage === 'assign') {
    const unassigned = items.filter((it) => it.people.length === 0)
    const done = items.length - unassigned.length
    const proceed = () => next('extras')
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={progressIndex('assign')}
        direction={dir}
        onBack={onBack}
        primary={{
          label: cta,
          disabled: items.length === 0,
          onPress: () => {
            if (unassigned.length === 0) return proceed()
            Alert.alert(
              t('bill.unassignedTitle', { count: unassigned.length }),
              t('bill.unassignedBody'),
              [
                { text: t('bill.keepAssigning'), style: 'cancel' },
                {
                  text: t('bill.shareRest'),
                  onPress: () => {
                    setItems((its) => its.map((it) => (it.people.length ? it : { ...it, people: [...people] })))
                    proceed()
                  },
                },
                { text: t('bill.leaveOut'), style: 'destructive', onPress: proceed },
              ],
            )
          },
        }}
      >
        <StepTitle step={3} steps={STEPS} title={t('bill.q.assign')} hint={t('bill.q.assignHint')} />
        <SectionLabel>{t('bill.assignedCount', { done, total: items.length })}</SectionLabel>
        <AssignStep
          items={items}
          people={people}
          onToggle={toggle}
          onAll={shareAll}
          onRemove={removeItem}
          money={money}
        />
      </WizardScreen>
    )
  }

  const tipOnBill = billTip > 0 && tip.kind === 'amount' && tip.amount === billTip
  const billTipPct = wholePct(billTip, result.subtotal)

  if (stage === 'extras') {
    const included = tipOnBill && !changeTip
    return (
      <WizardScreen
        kind="items"
        steps={STEPS}
        index={progressIndex('extras')}
        direction={dir}
        onBack={onBack}
        primary={{ label: cta, onPress: () => next('summary') }}
      >
        <StepTitle
          step={4}
          steps={STEPS}
          title={included ? t('bill.q.tipIncluded') : tax > 0 ? t('bill.q.extras') : t('calc.q.tip')}
          hint={included ? t('bill.q.tipIncludedHint') : tax > 0 ? t('bill.q.extrasHint') : t('bill.q.tipHint')}
        />
        <View style={[toolCard(c), { marginBottom: sp.xl, padding: sp.md, gap: 4 }]}>
          <Line label={t('bill.subtotal')} value={money(result.subtotal)} />
          {tax > 0 ? <Line label={t('bill.taxFromPhoto')} value={money(tax)} /> : null}
          {included ? (
            <>
              <Line
                label={billTipPct ? `${t('bill.tipOnBill')} · ${billTipPct}%` : t('bill.tipOnBill')}
                value={money(billTip)}
              />
              <Line label={t('bill.billTotal')} value={money(result.total)} />
            </>
          ) : null}
        </View>
        {included ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setChangeTip(true)}
            style={{ alignSelf: 'center', padding: sp.md }}
          >
            <Txt style={{ fontFamily: fonts.semibold, fontSize: 14, color: TINT }}>{t('bill.changeTip')}</Txt>
          </Pressable>
        ) : (
          <>
            <SectionLabel>{t('bill.tip')}</SectionLabel>
            <TipGrid base={result.subtotal} value={tip} onChange={setTip} fromBill={billTip} money={money} />
          </>
        )}
      </WizardScreen>
    )
  }

  // ── summary ─────────────────────────────────────────────────────────────
  const tipLabel =
    tip.kind === 'amount'
      ? `${t('calc.tipFromBill')} · ${money(result.tip)}`
      : tip.pct === 0
        ? t('calc.noTip')
        : `${tip.pct}% · ${money(result.tip)}`

  // My own line, when I'm one of the people splitting — and never an amount in
  // another currency than the one Money is kept in.
  const me = profile ? profile.display_name?.trim() || profile.email : null
  const mine = result.people.find((p) => p.name === me)?.total ?? 0
  const canAdd = mine > 0 && (!currency || currency === deviceCurrency())

  function share() {
    const lines = [
      t('bill.shareHeader', { total: money(result.total) }),
      ...result.people.map((p) => `${p.name}: ${money(p.total)}`),
    ]
    void Share.share({ message: lines.join('\n') })
  }

  function newPhoto() {
    Alert.alert(t('bill.newPhotoTitle'), t('bill.newPhotoBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('bill.openCamera'),
        onPress: () => {
          setItems([])
          setEditing(false)
          go('intro')
        },
      },
    ])
  }

  return (
    <WizardScreen
      kind="items"
      steps={STEPS}
      index={progressIndex('summary')}
      direction={dir}
      onBack={onBack}
      swipeBack
      primary={{ label: t('calc.share'), onPress: share, icon: <Share2 size={18} color="#fff" /> }}
      secondary={{ label: t('common.close'), onPress: exit }}
    >
      <StepTitle step={5} steps={STEPS} title={t('calc.q.summary')} hint={t('bill.summaryHint')} />
      <SummaryStep result={result} money={money} />
      <View style={{ height: sp.lg }} />
      <View style={[toolCard(c), { overflow: 'hidden' }]}>
        <EditRow first icon={UsersRound} label={t('bill.peopleShort')} value={String(people.length)} onPress={() => edit('people')} />
        <EditRow
          icon={ReceiptText}
          label={t('bill.items')}
          value={t('bill.assignedShort', { done: items.length - result.unassigned.length, total: items.length })}
          onPress={() => edit('assign')}
        />
        <EditRow icon={HandCoins} label={t('bill.tip')} value={tipLabel} onPress={() => edit('extras')} />
      </View>
      {canAdd ? <AddToMoney amount={mine} /> : null}
      <Pressable onPress={newPhoto} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'center', padding: sp.md, marginTop: sp.sm }}>
        <Camera size={16} color={TINT} />
        <Txt style={{ fontFamily: fonts.semibold, fontSize: 14, color: TINT }}>{t('bill.newPhoto')}</Txt>
      </Pressable>
    </WizardScreen>
  )
}

// ── Step bodies (module scope — never define components inside a render) ──

function IntroStep() {
  const { c } = useTheme()
  const { t } = useI18n()
  const tips: { icon: typeof Camera; text: string }[] = [
    { icon: ReceiptText, text: t('bill.intro.tip1') },
    { icon: Sun, text: t('bill.intro.tip2') },
    { icon: Sparkles, text: t('bill.intro.tip3') },
  ]
  return (
    <View>
      <View style={{ alignSelf: 'center', marginTop: sp.sm }}>
        <ToolHeroArt kind="items" size={128} />
      </View>
      <StepTitle step={1} steps={STEPS} title={t('bill.intro.title')} hint={t('bill.intro.body')} />
      <View style={[toolCard(c), { overflow: 'hidden' }]}>
        {tips.map(({ icon: Icon, text }, i) => (
          <View
            key={text}
            style={[styles.tipRow, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }]}
          >
            <RowIcon Icon={Icon} tint={TINT} />
            <Txt style={{ flex: 1, fontSize: 15, color: c.text }}>{text}</Txt>
          </View>
        ))}
      </View>
    </View>
  )
}

/** Processing screen: the photo with a sweeping scan line and a short
 *  checklist. The API is ONE request, so the middle stages are paced on a
 *  timer — they describe what the server is doing, they don't track it. */
function ScanningStep({ scan }: { scan: ScanState }) {
  const { c } = useTheme()
  const { t } = useI18n()
  const [tick, setTick] = useState(0)
  const sweep = useSharedValue(0)
  const working = scan.phase === 'working'

  useEffect(() => {
    if (!working) return
    const a = setTimeout(() => setTick(1), 1200)
    const b = setTimeout(() => setTick(2), 4500)
    return () => {
      clearTimeout(a)
      clearTimeout(b)
    }
  }, [working, scan.uri])

  useEffect(() => {
    sweep.set(0)
    sweep.set(withRepeat(withTiming(1, { duration: 1600, easing: Easing.inOut(Easing.quad) }), -1, true))
  }, [sweep])

  const lineStyle = useAnimatedStyle(() => ({ top: `${sweep.get() * 100}%` }))

  const stages = [t('bill.stage.upload'), t('bill.stage.items'), t('bill.stage.totals')]
  const doneUpTo = scan.phase === 'done' ? stages.length : scan.phase === 'error' ? -1 : tick

  return (
    <View style={{ alignItems: 'center' }}>
      <View style={[styles.photo, { borderColor: c.border, backgroundColor: c.surface }]}>
        <Image source={{ uri: scan.uri }} style={StyleSheet.absoluteFill} contentFit="cover" />
        {working ? (
          <Animated.View style={[styles.scanLine, { backgroundColor: TINT, shadowColor: TINT }, lineStyle]} />
        ) : null}
        {scan.phase === 'done' ? (
          <GradientBox colors={LOOK.colors} radius={28} style={styles.photoBadge}>
            <Check size={28} color="#ffffff" strokeWidth={3} />
          </GradientBox>
        ) : null}
      </View>

      {scan.phase === 'error' ? (
        <View style={{ alignItems: 'center', gap: sp.sm, marginTop: sp.xl }}>
          <TriangleAlert size={28} color={c.expense} />
          <Txt variant="h2" style={{ textAlign: 'center' }}>
            {scan.reason === 'monthly_cap' ? t('bill.scanLimitReached') : t('bill.scanFailedTitle')}
          </Txt>
          <Txt variant="muted" style={{ textAlign: 'center' }}>
            {scan.reason === 'monthly_cap' ? scan.message || t('bill.scanLimitBody') : t('bill.scanFailed')}
          </Txt>
        </View>
      ) : (
        <View style={{ alignSelf: 'stretch', marginTop: sp.xl, gap: sp.md }}>
          <Txt style={{ fontFamily: fonts.display, fontSize: 26, lineHeight: 32, textAlign: 'center', marginBottom: sp.xs }}>
            {scan.phase === 'done' ? t('bill.foundItems', { count: scan.count }) : t('bill.scanning')}
          </Txt>
          {stages.map((label, i) => {
            const done = i < doneUpTo
            const active = i === doneUpTo
            return (
              <View key={label} style={styles.stageRow}>
                <View style={styles.stageIcon}>
                  {done ? (
                    <Check size={18} color={TINT} strokeWidth={3} />
                  ) : active ? (
                    <ActivityIndicator size="small" color={TINT} />
                  ) : (
                    <View style={[styles.stageDot, { backgroundColor: c.surface2 }]} />
                  )}
                </View>
                <Txt style={{ color: done || active ? c.text : c.textFaint }}>{label}</Txt>
              </View>
            )
          })}
        </View>
      )}
    </View>
  )
}

function FoundBanner({ count, subtotal, money }: { count: number; subtotal: number; money: Money }) {
  const { c } = useTheme()
  const { t } = useI18n()
  return (
    <View style={[styles.found, { backgroundColor: TINT + '14', borderColor: TINT + '55' }]}>
      <ReceiptText size={18} color={TINT} />
      <Txt style={{ flex: 1, color: c.text }}>
        {t('bill.foundSummary', { count, amount: money(subtotal) })}
      </Txt>
    </View>
  )
}

function PeopleStep({
  people,
  suggestions,
  nameInput,
  onNameInput,
  onAdd,
  onRemove,
}: {
  people: string[]
  suggestions: string[]
  nameInput: string
  onNameInput: (s: string) => void
  onAdd: (name: string) => void
  onRemove: (name: string) => void
}) {
  const { c } = useTheme()
  const { t } = useI18n()
  return (
    <View style={{ gap: sp.lg }}>
      {suggestions.length > 0 ? (
        <View>
          <SectionLabel>{t('bill.fromHousehold')}</SectionLabel>
          <View style={styles.wrap}>
            {suggestions.map((n) => (
              <Pressable
                key={n}
                onPress={() => onAdd(n)}
                style={({ pressed }) => [styles.suggest, { backgroundColor: c.card, borderColor: c.border, opacity: pressed ? 0.7 : 1 }]}
              >
                <Avatar name={n} sm />
                <Txt style={{ fontFamily: fonts.semibold, color: c.text }}>{firstName(n)}</Txt>
                <UserPlus size={15} color={TINT} />
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      <View style={{ flexDirection: 'row', gap: sp.sm }}>
        <TextInput
          value={nameInput}
          onChangeText={onNameInput}
          onSubmitEditing={() => onAdd(nameInput)}
          submitBehavior="submit"
          placeholder={t('bill.addName')}
          placeholderTextColor={c.textFaint}
          returnKeyType="done"
          autoCapitalize="words"
          style={[styles.nameInput, { backgroundColor: c.card, borderColor: c.border, color: c.text }]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('common.add')}
          onPress={() => onAdd(nameInput)}
          disabled={!nameInput.trim()}
          style={{ opacity: nameInput.trim() ? 1 : 0.4 }}
        >
          <GradientBox colors={LOOK.colors} radius={16} style={styles.addBtn}>
            <UserPlus size={20} color="#fff" />
          </GradientBox>
        </Pressable>
      </View>

      {people.length > 0 ? (
        <View>
          <SectionLabel>{t('bill.splittingCount', { count: people.length })}</SectionLabel>
          <View style={styles.wrap}>
            {people.map((p) => (
              <Pressable
                key={p}
                accessibilityLabel={t('common.removeName', { name: p })}
                onPress={() => onRemove(p)}
                style={[styles.person, { backgroundColor: colorFor(p) }]}
              >
                <Txt style={{ fontFamily: fonts.semibold, color: '#ffffff' }}>{firstName(p)}</Txt>
                <X size={14} color="#ffffff" />
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  )
}

function AssignStep({
  items,
  people,
  onToggle,
  onAll,
  onRemove,
  money,
}: {
  items: SplitItem[]
  people: string[]
  onToggle: (id: string, name: string) => void
  onAll: (id: string) => void
  onRemove: (id: string) => void
  money: Money
}) {
  const { c } = useTheme()
  const { t } = useI18n()
  return (
    <View style={{ gap: sp.sm }}>
      {items.map((it) => {
        const all = people.length > 1 && it.people.length === people.length
        const none = it.people.length === 0
        return (
          <View
            key={it.id}
            style={[
              styles.itemCard,
              { backgroundColor: c.card, borderColor: none ? TINT : c.border, borderWidth: none ? 1.5 : StyleSheet.hairlineWidth },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: sp.sm }}>
              <Txt style={{ flex: 1, fontFamily: fonts.semibold, color: c.text }} numberOfLines={2}>
                {it.name}
              </Txt>
              <Txt style={{ fontFamily: fonts.semibold, color: c.text, fontVariant: ['tabular-nums'] }}>
                {money(it.price)}
              </Txt>
              <Pressable
                accessibilityLabel={t('common.removeName', { name: it.name })}
                onPress={() => onRemove(it.id)}
                hitSlop={8}
              >
                <X size={18} color={c.textFaint} />
              </Pressable>
            </View>
            <View style={[styles.wrap, { marginTop: sp.sm }]}>
              {people.length > 1 ? (
                <ChoiceChip label={t('common.everyone')} on={all} tint={TINT} onPress={() => onAll(it.id)} />
              ) : null}
              {people.map((p) => {
                const on = it.people.includes(p)
                return (
                  <Pressable
                    key={p}
                    onPress={() => onToggle(it.id, p)}
                    style={[styles.chip, { backgroundColor: on ? colorFor(p) : c.surface }]}
                  >
                    <Txt style={{ fontSize: 13, fontFamily: fonts.semibold, color: on ? '#ffffff' : c.textMuted }}>
                      {firstName(p)}
                    </Txt>
                  </Pressable>
                )
              })}
            </View>
            {it.people.length > 1 ? (
              <Txt variant="faint" style={{ marginTop: 6 }}>
                {t('bill.splitWays', { count: it.people.length })} · {money(it.price / it.people.length)}
              </Txt>
            ) : null}
          </View>
        )
      })}
    </View>
  )
}

function SummaryStep({ result, money }: { result: ReturnType<typeof itemSplit>; money: Money }) {
  const { c } = useTheme()
  const { t } = useI18n()
  return (
    <View style={{ gap: sp.sm }}>
      <ResultHero kicker={t('bill.billTotal')} amount={money(result.total)}>
        <HeroLine faint>
          {t(result.tax > 0 ? 'bill.totalBreakdown' : 'bill.totalBreakdownNoTax', {
            subtotal: money(result.subtotal),
            tax: money(result.tax),
            tip: money(result.tip),
          })}
        </HeroLine>
      </ResultHero>
      {result.people.map((p) => (
        <PersonCard key={p.name} share={p} hasTax={result.tax > 0} money={money} />
      ))}
      {result.unassigned.length > 0 ? (
        <View style={[styles.found, { backgroundColor: TINT + '14', borderColor: TINT + '55' }]}>
          <TriangleAlert size={18} color={TINT} />
          <Txt style={{ flex: 1, color: c.text }}>
            {t('bill.leftOut', {
              count: result.unassigned.length,
              names: result.unassigned.map((i) => i.name).join(', '),
            })}
          </Txt>
        </View>
      ) : null}
    </View>
  )
}

function PersonCard({ share, hasTax, money }: { share: PersonShare; hasTax: boolean; money: Money }) {
  const { c } = useTheme()
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const Chevron = open ? ChevronUp : ChevronDown
  return (
    <Card onPress={() => setOpen((o) => !o)} style={{ paddingVertical: sp.md, borderRadius: 20 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: sp.md }}>
        <Avatar name={share.name} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Txt style={{ fontFamily: fonts.semibold, color: c.text }} numberOfLines={1}>
            {share.name}
          </Txt>
          <Txt variant="faint">{t('bill.itemsCount', { count: share.items.length })}</Txt>
        </View>
        <Txt style={{ fontSize: 20, fontFamily: fonts.display, color: c.text, fontVariant: ['tabular-nums'] }}>
          {money(share.total)}
        </Txt>
        <Chevron size={18} color={c.textFaint} />
      </View>
      {open ? (
        <View style={{ marginTop: sp.md, gap: 4, paddingLeft: 36 + sp.md }}>
          {share.items.map((it) => (
            <Line
              key={it.id}
              label={it.ways > 1 ? `${it.name} (÷${it.ways})` : it.name}
              value={money(it.share)}
              small
            />
          ))}
          <Line label={t(hasTax ? 'bill.taxTipShare' : 'bill.tip')} value={money(share.extras)} small />
        </View>
      ) : null}
    </Card>
  )
}

function Line({ label, value, small }: { label: string; value: string; small?: boolean }) {
  const { c } = useTheme()
  return (
    <View style={styles.line}>
      <Txt variant={small ? 'faint' : 'muted'} style={{ flex: 1 }} numberOfLines={1}>
        {label}
      </Txt>
      <Txt
        style={{
          fontSize: small ? 13 : 16,
          fontFamily: fonts.semibold,
          color: small ? c.textMuted : c.text,
          fontVariant: ['tabular-nums'],
        }}
      >
        {value}
      </Txt>
    </View>
  )
}

const styles = StyleSheet.create({
  tipRow: { flexDirection: 'row', gap: sp.md, alignItems: 'center', paddingHorizontal: sp.md, paddingVertical: 14 },
  photo: {
    width: 200,
    height: 260,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    marginTop: sp.xl,
  },
  scanLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 3,
    shadowOpacity: 0.9,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 0 },
  },
  photoBadge: {
    position: 'absolute',
    alignSelf: 'center',
    top: '50%',
    marginTop: -28,
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stageRow: { flexDirection: 'row', alignItems: 'center', gap: sp.md, paddingHorizontal: sp.xl },
  stageIcon: { width: 24, alignItems: 'center' },
  stageDot: { width: 8, height: 8, borderRadius: 4 },
  found: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: sp.sm,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: sp.md,
    marginBottom: sp.lg,
  },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: sp.sm },
  suggest: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 4,
    paddingRight: sp.md,
    paddingVertical: 4,
  },
  person: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: radius.pill,
    paddingHorizontal: sp.md,
    paddingVertical: 8,
  },
  nameInput: {
    flex: 1,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: sp.md,
    paddingVertical: 13,
    fontSize: 16,
  },
  addBtn: { width: 50, flex: 1, alignItems: 'center', justifyContent: 'center' },
  itemCard: { borderRadius: 20, padding: sp.md },
  chip: { borderRadius: radius.pill, paddingHorizontal: sp.md, paddingVertical: 6 },
  line: { flexDirection: 'row', alignItems: 'center', gap: sp.sm, paddingVertical: 2 },
})
