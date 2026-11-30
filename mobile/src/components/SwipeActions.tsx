// The action panel behind a swipe row (ReanimatedSwipeable's renderRightActions).
//
// ReanimatedSwipeable (Gesture Handler 3) keeps the panel mounted BEHIND the row
// at all times. Our rows are translucent glass, so a red Delete panel showed
// through every row at rest. The old `Swipeable` didn't have this problem.
// This keeps the panel invisible until the row actually moves, then fades it in.
import type { ReactNode } from 'react'
import Animated, { Extrapolation, interpolate, useAnimatedStyle, type SharedValue } from 'react-native-reanimated'

export function SwipeActions({ progress, children }: { progress: SharedValue<number>; children: ReactNode }) {
  const style = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.25], [0, 1], Extrapolation.CLAMP),
  }))
  return <Animated.View style={[{ flexDirection: 'row' }, style]}>{children}</Animated.View>
}
