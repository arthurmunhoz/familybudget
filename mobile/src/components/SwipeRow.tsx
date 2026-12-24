// A list row that swipes left to reveal an action (Delete).
//
// Replaces Gesture Handler's ReanimatedSwipeable, which activates after 10pt of
// sideways drift no matter how far the finger has already gone up or down, and
// has no option to change that. A thumb scrolls in an arc, so scrolling a list
// half-opened a row's red Delete, and on Android the swipe then cancelled the
// list's own scroll mid-gesture (2026-12-24, video from the owner's family).
// Here the swipe gives up as soon as the finger moves vertically first.
//
// The action panel rides in attached to the row's right edge rather than
// sitting behind it: our rows are translucent, so anything behind shows through.
import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react'
import { StyleSheet, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'

import { Pressable } from '@/components/Pressable'

export type SwipeRowMethods = { close: () => void }

/** Sideways travel that starts a swipe, and vertical travel that rules it out. */
const START_X = 18
const FAIL_Y = 10
const SETTLE = { duration: 200, easing: Easing.out(Easing.cubic) }

export function SwipeRow({
  ref,
  action,
  children,
}: {
  ref?: Ref<SwipeRowMethods>
  /** The panel's content; it sets its own width. */
  action: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const tx = useSharedValue(0)
  const startX = useSharedValue(0)
  const actionW = useSharedValue(0)

  const close = () => {
    tx.set(withTiming(0, SETTLE))
    setOpen(false)
  }
  useImperativeHandle(ref, () => ({ close }))

  const pan = Gesture.Pan()
    .activeOffsetX([-START_X, START_X])
    .failOffsetY([-FAIL_Y, FAIL_Y])
    .onStart(() => {
      startX.set(tx.get())
    })
    .onUpdate((e) => {
      tx.set(Math.min(0, Math.max(-actionW.get(), startX.get() + e.translationX)))
    })
    .onEnd((e) => {
      const w = actionW.get()
      const flick = Math.abs(e.velocityX) > 500
      const opens = w > 0 && (flick ? e.velocityX < 0 : tx.get() < -w / 2)
      tx.set(withTiming(opens ? -w : 0, SETTLE))
      scheduleOnRN(setOpen, opens)
    })

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: tx.get() }] }))
  const actionStyle = useAnimatedStyle(() => ({
    // Hidden until measured, or it would sit over the row for a frame.
    opacity: tx.get() < 0 ? 1 : 0,
    transform: [{ translateX: actionW.get() + tx.get() }],
  }))

  return (
    <GestureDetector gesture={pan}>
      <View style={styles.clip}>
        <Animated.View style={rowStyle}>
          {children}
          {/* While open, a tap on the row closes it instead of acting on it. */}
          {open ? <Pressable accessible={false} onPress={close} style={StyleSheet.absoluteFill} /> : null}
        </Animated.View>
        <Animated.View
          pointerEvents={open ? 'auto' : 'none'}
          accessibilityElementsHidden={!open}
          importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
          onLayout={(e) => actionW.set(e.nativeEvent.layout.width)}
          style={[styles.action, actionStyle]}
        >
          {action}
        </Animated.View>
      </View>
    </GestureDetector>
  )
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  action: { position: 'absolute', top: 0, bottom: 0, right: 0, flexDirection: 'row' },
})
