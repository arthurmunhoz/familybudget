// Warms Roof's model cache for a Plus household when the app opens and on
// every return to the foreground (throttled in warmRoof). Mounted once,
// globally, from app/_layout.tsx.
import { useEffect } from 'react'
import { AppState } from 'react-native'

import { warmRoof } from '@/lib/assistant'
import { usePlus } from '@/lib/plus'

export function useRoofWarmup(): void {
  const { isPlus } = usePlus()

  useEffect(() => {
    if (!isPlus) return
    warmRoof()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') warmRoof()
    })
    return () => sub.remove()
  }, [isPlus])
}
