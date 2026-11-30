// Shared UI primitives for the One Roof RN app — themed Screen, header, card,
// button, text, and text field. Every module screen builds from these so the
// "Warm Hearth" look stays consistent.
import { useRef, type ReactNode, type Ref } from 'react'
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Animated,
  ScrollView,
  StyleSheet,
  Text,
  type TextProps,
  TextInput,
  type TextInputProps,
  View,
  type StyleProp,
  type ViewStyle,
  type ScrollViewInstance,
  type TextInputInstance,
  type ViewInstance,
} from 'react-native'
import { Pressable } from './Pressable'
import type { ScrollViewProps } from 'react-native'
import { SafeAreaView, useSafeAreaInsets, type Edge } from 'react-native-safe-area-context'
import { ChevronLeft, Plus, Sparkles } from 'lucide-react-native'
import { router } from 'expo-router'

import { fonts, radius, sp, useTheme } from '../theme/theme'
import { pickOn } from '../theme/contrast'
import { useBottomGap } from '../hooks/useBottomGap'
import { useRevealOnFocus } from './KeyboardScroll'
import { GradientBox } from './home/GradientBox'

type TxtVariant = 'display' | 'title' | 'h2' | 'body' | 'muted' | 'faint' | 'label'

export function Txt({
  variant = 'body',
  style,
  ...rest
}: TextProps & { variant?: TxtVariant }) {
  const { c } = useTheme()
  const map: Record<TxtVariant, object> = {
    display: { fontSize: 30, fontFamily: fonts.display, color: c.text, letterSpacing: -0.3 },
    title: { fontSize: 24, fontFamily: fonts.displaySemi, color: c.text, letterSpacing: -0.2 },
    h2: { fontSize: 18, fontFamily: fonts.semibold, color: c.text },
    body: { fontSize: 16, fontFamily: fonts.body, color: c.text },
    muted: { fontSize: 14, fontFamily: fonts.body, color: c.textMuted },
    faint: { fontSize: 13, fontFamily: fonts.body, color: c.textFaint },
    label: { fontSize: 13, fontFamily: fonts.semibold, color: c.textMuted },
  }
  return <Text {...rest} style={[map[variant], style]} />
}

/** Tap anything inert to put the keyboard away.
 *
 *  This is the app's way out of a keyboard. It replaced
 *  `keyboardDismissMode="on-drag"` on 2026-08-20: dismissing on scroll meant
 *  you could not move a form up to read what you were typing without losing
 *  the keyboard, which is the opposite of what scrolling is for.
 *
 *  It only claims a touch while the keyboard is UP. Buttons, rows and text
 *  fields still win the responder first, as with any parent. But a wrapper
 *  that claimed EVERY unclaimed touch (it used to be a Pressable) took the
 *  touches that start on inert content INSIDE a scroller it wraps — plain
 *  text, a non-button card, a section header — and the scroller never saw the
 *  drag. "A scroll gesture takes the responder away on its first move" was the
 *  assumption, and on iOS it is false: Admin → household could only be
 *  scrolled by starting the drag on a text field (2026-10-11). With the
 *  keyboard down there is nothing to dismiss, so it now stands aside entirely.
 *  Prefer not to wrap a scroller at all: scrollers cover their own inert space
 *  through `keyboardShouldPersistTaps="handled"`; this is for the fixed chrome
 *  around them (headers, backgrounds) and sheet panels.
 *  `accessible={false}` keeps it out of VoiceOver — it is not a control.
 *
 *  `style` is applied as-is and nothing is assumed, so this can either WRAP a
 *  page (`style={{ flex: 1 }}`) or BE a sheet panel — pass the panel's own
 *  style and drop the View it replaces, and the layout is unchanged. */
export function DismissKeyboard({
  children,
  style,
}: {
  children: ReactNode
  style?: StyleProp<ViewStyle>
}) {
  return (
    <View
      accessible={false}
      style={style}
      onStartShouldSetResponder={() => Keyboard.isVisible()}
      onResponderRelease={() => Keyboard.dismiss()}
    >
      {children}
    </View>
  )
}

export function Screen({
  children,
  scroll = false,
  pad = true,
  edges = ['top', 'left', 'right'],
  header,
  scrollRef,
  onScroll,
}: {
  children: ReactNode
  scroll?: boolean
  pad?: boolean
  edges?: Edge[]
  /** Rendered fixed above the scroll area — stays put while `children` scroll.
   *  Pass an <AppHeader/> here instead of as the first child so it doesn't
   *  scroll away. */
  header?: ReactNode
  /** Optional ref to the inner ScrollView (only when `scroll`) — for
   *  programmatic scroll-to, e.g. deep-linking to a section. */
  scrollRef?: Ref<ScrollViewInstance>
  /** Scroll handler for the inner ScrollView (only when `scroll`) — e.g. an
   *  `Animated.event` driving a collapsing header. The scroller is an
   *  `Animated.ScrollView`, so a NATIVE-driven event attaches here. */
  onScroll?: ScrollViewProps['onScroll']
}) {
  const { c } = useTheme()
  const inner = pad ? { paddingHorizontal: sp.lg } : undefined
  // The scroller runs to the screen's bottom edge (`edges` deliberately omits
  // 'bottom'), so the tail padding is also what keeps the LAST item clear of
  // the system bar. sp.xxl alone left it under Android's navigation bar.
  const tail = useBottomGap(sp.xxl)
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={edges}>
      {/* Tap-to-dismiss covers the fixed HEADER only — never a scroller. A
          Pressable wrapped AROUND a ScrollView claims every touch that starts
          on inert content (plain text, a non-button card), and the scroll view
          then never sees the drag: Admin → household could only be scrolled by
          starting the drag on a text field (2026-10-11). Inside the scroller,
          keyboardShouldPersistTaps="handled" already dismisses on a tap that
          no child claims, so the body needs no wrapper at all. */}
      {header ? <DismissKeyboard style={inner}>{header}</DismissKeyboard> : null}
      {scroll ? (
        // `padding` is what makes the keyboard's top edge the bottom of the
        // page: the KAV grows a bottom pad the height of the keyboard, so the
        // scroller shrinks to the space left above it and every row can be
        // reached by scrolling WITHOUT the keyboard getting in the way.
        // On BOTH platforms: under edge-to-edge Android does NOT resize the
        // window for the keyboard (adjustResize is a no-op there), so leaving
        // Android to the OS let the keyboard cover any field low on the page —
        // the Nudges "write your own" box and Settings' home city (2026-11).
        // Shopping's add bar learned this first.
        <KeyboardAvoidingView
          behavior="padding"
          style={{ flex: 1 }}
        >
          <Animated.ScrollView
            ref={scrollRef}
            style={{ flex: 1 }}
            contentContainerStyle={[{ paddingBottom: tail }, inner]}
            // A tap on inert content puts the keyboard away; a tap on a button
            // still lands. Scrolling deliberately does NOT dismiss (see
            // DismissKeyboard) — you need to be able to scroll a form to read
            // what you are typing.
            keyboardShouldPersistTaps="handled"
            onScroll={onScroll}
            scrollEventThrottle={16}
          >
            {children}
          </Animated.ScrollView>
        </KeyboardAvoidingView>
      ) : (
        <View style={[{ flex: 1 }, inner]}>{children}</View>
      )}
    </SafeAreaView>
  )
}

export function AppHeader({
  title,
  onBack,
  right,
  icon,
}: {
  title: string
  onBack?: () => void
  right?: ReactNode
  /** App/section icon shown between the back arrow and the title (PWA standard).
   *  Use this for the screen's identity icon; keep `right` for action buttons. */
  icon?: ReactNode
}) {
  const { c } = useTheme()
  const back = onBack ?? (() => (router.canGoBack() ? router.back() : router.replace('/')))
  return (
    <View style={styles.header}>
      <View style={styles.headerLeft}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={back}
          hitSlop={10}
          style={styles.backBtn}
        >
          <ChevronLeft size={26} color={c.text} />
        </Pressable>
        {icon ? <View style={{ marginRight: 2 }}>{icon}</View> : null}
        <Txt variant="title">{title}</Txt>
      </View>
      {right}
    </View>
  )
}

export function Card({
  children,
  style,
  onPress,
}: {
  children: ReactNode
  style?: ViewStyle
  onPress?: () => void
}) {
  const { c } = useTheme()
  const base: ViewStyle = {
    backgroundColor: c.card,
    borderRadius: radius.md,
    padding: sp.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
  }
  if (onPress) {
    return (
      <Pressable onPress={onPress} style={({ pressed }) => [base, pressed && { backgroundColor: c.cardActive }, style]}>
        {children}
      </Pressable>
    )
  }
  return <View style={[base, style]}>{children}</View>
}

/** Mix a #rrggbb colour toward white (amt 0…1). Non-hex input is returned
 *  unchanged — the gradient then just reads as flat. */
function lighten(hex: string, amt: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) return hex
  const n = parseInt(m[1], 16)
  const ch = (v: number) => Math.round(v + (255 - v) * amt)
  const r = ch((n >> 16) & 255)
  const g = ch((n >> 8) & 255)
  const b = ch(n & 255)
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
}

/**
 * The app's button (2026-11 refresh, owner: the old flat 12pt rectangle looked
 * dated next to the redesigned screens). Taller (54pt), rounder (18pt), the
 * filled variants are a soft diagonal gradient of their colour with a tinted
 * shadow, and a press shrinks it a touch instead of only fading. `secondary`
 * is a card-coloured button with a hairline border. Pass `colors` to fill a
 * primary button with a specific gradient (a team, an app), `icon` for a
 * leading glyph.
 */
export function Btn({
  title,
  onPress,
  variant = 'primary',
  disabled,
  loading,
  style,
  curveBottom = false,
  colors,
  icon,
}: {
  title: string
  onPress: () => void
  /** `danger` = a destructive/stop action, filled RED. Deliberately a fill and
   *  not the app's usual red-label-on-plain (Disconnect, Delete account): that
   *  measures 3.3:1 in light mode, under AA for this 16pt label. A fill with
   *  pickOn() lands at 4.7–5.8:1 in both shipping modes, the same way the
   *  primary button derives c.onAction. The label colour has to live here —
   *  callers can restyle the box via `style`, but not the text. */
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  disabled?: boolean
  loading?: boolean
  style?: ViewStyle
  /** Screen-curve rounded bottom corners (top stays rounded) — for a button
   *  docked to the bottom of a sheet/screen, matching NewItemButton. */
  curveBottom?: boolean
  /** Primary only: fill with this gradient instead of the theme's action colour. */
  colors?: readonly [string, string]
  icon?: React.ReactNode
}) {
  const { c } = useTheme()
  const filled = variant === 'primary' || variant === 'danger'
  const base = variant === 'danger' ? c.expense : c.action
  const fill: readonly [string, string] | null = filled ? (variant === 'primary' && colors ? colors : [lighten(base, 0.16), base]) : null
  const fg = variant === 'primary' ? (colors ? '#fff' : c.onAction) : variant === 'danger' ? pickOn(c.expense) : c.text
  const R = 18
  const corners = curveBottom
    ? {
        borderTopLeftRadius: R,
        borderTopRightRadius: R,
        borderBottomLeftRadius: Math.max(CURVE_RADIUS, R),
        borderBottomRightRadius: Math.max(CURVE_RADIUS, R),
      }
    : { borderRadius: R }
  const off = disabled || loading
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={off}
      style={({ pressed }) => [
        {
          ...corners,
          minHeight: 54,
          paddingVertical: 15,
          paddingHorizontal: sp.lg,
          flexDirection: 'row' as const,
          gap: 8,
          alignItems: 'center' as const,
          justifyContent: 'center' as const,
          backgroundColor: filled ? fill![1] : variant === 'secondary' ? c.card : 'transparent',
          borderWidth: variant === 'secondary' ? StyleSheet.hairlineWidth : 0,
          borderColor: c.border,
          opacity: disabled ? 0.45 : pressed ? 0.92 : 1,
          transform: [{ scale: pressed && !off ? 0.98 : 1 }],
        },
        filled && !disabled
          ? {
              shadowColor: fill![1],
              shadowOpacity: 0.28,
              shadowRadius: 14,
              shadowOffset: { width: 0, height: 6 },
              elevation: 3,
            }
          : null,
        style,
      ]}
    >
      {fill ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, corners, { overflow: 'hidden' }]}>
          <GradientBox colors={fill} radius={0} style={StyleSheet.absoluteFill} />
        </View>
      ) : null}
      {loading ? (
        <ActivityIndicator color={fg} />
      ) : (
        <>
          {icon}
          <Text style={{ color: fg, fontSize: 16.5, fontFamily: fonts.semibold }}>{title}</Text>
        </>
      )}
    </Pressable>
  )
}

export function Field({
  label,
  style,
  onFocus,
  ...rest
}: TextInputProps & {
  label?: string
  /** Forwarded to the TextInput (via `rest`) — e.g. to focus it from a modal's onShow. */
  ref?: Ref<TextInputInstance>
}) {
  const { c } = useTheme()
  // Inside a <KeyboardScroll>, focusing scrolls this row into view above the
  // keyboard. Inert everywhere else — see components/KeyboardScroll.tsx.
  const reveal = useRevealOnFocus()
  const row = useRef<ViewInstance>(null)
  return (
    <View ref={row} style={{ gap: 6 }}>
      {label ? <Txt variant="label">{label}</Txt> : null}
      <TextInput
        onFocus={(e) => {
          reveal(row.current)
          onFocus?.(e)
        }}
        // Puts a "Done" toolbar above the NUMBER PADS (number/decimal/phone) —
        // the keyboards with no return key to dismiss with. RN builds the
        // toolbar natively from this label; it ignores the prop on keyboards
        // that already have a return key, so it's safe to set unconditionally.
        //
        // This REPLACED a custom <InputAccessoryView> mounted once at the app
        // root, which never rendered: under the New Architecture the accessory
        // binds to its TextInput in didMoveToWindow, a one-shot lookup that ran
        // at launch when no matching input existed yet. Worse, setting
        // `inputAccessoryViewID` makes RN skip this native toolbar, so the old
        // code actively removed the Done button it was trying to add. Don't
        // reintroduce inputAccessoryViewID here — see mobile/CLAUDE.md.
        placeholderTextColor={c.textFaint}
        style={[
          {
            backgroundColor: c.card,
            borderRadius: radius.md,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: c.border,
            paddingHorizontal: sp.md,
            paddingVertical: 12,
            fontSize: 16,
            color: c.text,
          },
          style,
        ]}
        {...rest}
      />
    </View>
  )
}

export function EmptyState({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <View style={{ alignItems: 'center', justifyContent: 'center', flex: 1, gap: 6, padding: sp.xl }}>
      <Txt variant="h2" style={{ textAlign: 'center' }}>
        {title}
      </Txt>
      {subtitle ? (
        <Txt variant="muted" style={{ textAlign: 'center' }}>
          {subtitle}
        </Txt>
      ) : null}
    </View>
  )
}

export function Loader() {
  const { c } = useTheme()
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <ActivityIndicator color={c.accent} />
    </View>
  )
}

// iPhones get screen-corner-like rounding on the bottom-bar button.
const CURVE_RADIUS = Platform.OS === 'ios' ? 40 : 12

/**
 * The dashed "＋ New …" action pinned to the bottom of a list screen — Budgets
 * ("New budget"), Months ("New month/week/day"), Calendar ("New event"). One
 * component so the identical gesture reads the same everywhere instead of a
 * filled button here and a dashed one there.
 *
 * Drop it straight inside a bottom-anchored container (a plain `View` at
 * `bottom: 0`, NOT a bottom `SafeAreaView`): it carries its own margins AND a
 * trimmed bottom inset, so it hugs the screen's own curved corner instead of
 * floating above the full home-indicator inset.
 */
export function NewItemButton({
  label,
  onPress,
  disabled,
  loading,
  plus,
  colors,
}: {
  label: string
  onPress: () => void
  /** Fill it with this gradient (white label + a plus) instead of the dashed
   *  outline — for a screen whose main action this is (Money's New budget). */
  colors?: readonly [string, string]
  disabled?: boolean
  /** Swap the label for a spinner (e.g. while a file picker or a create call is
   *  in flight). Also blocks taps, like `disabled`. */
  loading?: boolean
  /** Mark this as a Plus-gated action with a Sparkles glyph, so people can see
   *  it costs money BEFORE tapping and landing on the paywall. The button stays
   *  enabled — tapping is what opens the upsell. */
  plus?: boolean
}) {
  const { c } = useTheme()
  // Half the inset still clears iOS's home indicator; on Android the whole
  // navigation bar has to be cleared or it sits on top of the button. The sp.xs
  // floor covers home-button devices (inset 0) so it never sits flush on the
  // bezel. See hooks/useBottomGap.
  const bottom = useBottomGap(sp.xs)
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled || loading}
      onPress={onPress}
      style={({ pressed }) => ({
        alignItems: 'center',
        justifyContent: 'center',
        // Hold the label's height so swapping to the spinner doesn't reflow the
        // row (the spinner is shorter than the 16pt text line).
        minHeight: 16,
        marginHorizontal: sp.lg,
        marginTop: sp.sm,
        marginBottom: bottom,
        paddingVertical: 16,
        ...(colors
          ? { overflow: 'hidden' as const, flexDirection: 'row' as const, gap: 8 }
          : { borderWidth: 1, borderStyle: 'dashed' as const, borderColor: c.textFaint }),
        // Bottom corners follow the iPhone screen curve (normal on Android).
        borderTopLeftRadius: radius.md,
        borderTopRightRadius: radius.md,
        borderBottomLeftRadius: CURVE_RADIUS,
        borderBottomRightRadius: CURVE_RADIUS,
        opacity: disabled ? 0.5 : pressed ? 0.6 : 1,
      })}
    >
      {colors ? <GradientBox colors={colors} radius={0} style={StyleSheet.absoluteFill} /> : null}
      {loading ? (
        <ActivityIndicator color={colors ? '#fff' : c.accent} />
      ) : colors ? (
        <>
          <Plus size={18} color="#fff" strokeWidth={2.6} />
          <Txt style={{ color: '#fff', fontFamily: fonts.semibold, fontSize: 16 }}>{label.replace(/^[+＋]\s*/, '')}</Txt>
        </>
      ) : (
        <Txt style={{ color: c.accent, fontFamily: fonts.semibold, fontSize: 16 }}>{label}</Txt>
      )}
      {/* Sits on the top border near the right corner, rather than inside next
          to the label — it marks the button without competing with its text.
          Pulled in from the corner (right: 3) so it straddles the straight run
          of the border instead of the 12pt corner radius. */}
      {plus ? (
        <View style={{ position: 'absolute', top: colors ? 8 : -7, right: colors ? 14 : 3 }}>
          <Sparkles size={14} color={colors ? '#fff' : c.accent} />
        </View>
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: sp.sm,
    paddingBottom: sp.md,
    minHeight: 44,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 },
  backBtn: { marginLeft: -6, padding: 2 },
})
