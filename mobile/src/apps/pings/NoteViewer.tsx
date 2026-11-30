// Full-screen view of a hand-drawn note (migration 112). Opens from the note's
// card on the Home: the sheet floats in over a dimmed screen, with who sent
// it and when; Save and Close at the bottom (opening it counts as seen —
// the banner acks a received note when it opens). With a `pingId`, a heart in
// the corner keeps the note on the wall for good (migration 113; hidden on a
// server without it).
// "Save" downloads the PNG and opens the system share sheet, whose "Save
// Image" (iOS) / save-to-gallery (Android) puts it in the photos — the same
// route the printables use, so no photo-library module is needed.
/* eslint-disable @typescript-eslint/no-require-imports -- expo-sharing loaded lazily (older binaries) */
import { useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Animated, Modal, Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Image } from 'expo-image'
import { Download, Heart, Trash2, X } from 'lucide-react-native'
import { File, Paths } from 'expo-file-system'

import { Txt } from '@/components/ui'
import { useI18n } from '@/hooks/useI18n'
import { haptic } from '@/apps/games/feedback'
import { isFavorite, setFavorite } from '@/lib/notes'
import { fonts, sp } from '@/theme/theme'

export function NoteViewer({
  url,
  pingId,
  title,
  sub,
  onClose,
  remove,
}: {
  url: string
  pingId?: string
  title: string
  sub: string
  onClose: () => void
  /** Bin in the corner (migration 114): `mine` = the sender deletes it for
   *  everyone; otherwise it only leaves this member's wall. */
  remove?: { mine: boolean; run: () => Promise<boolean> }
}) {
  const { t } = useI18n()
  const insets = useSafeAreaInsets()
  const [pop] = useState(() => new Animated.Value(0))
  const [saving, setSaving] = useState(false)
  // null = unknown or not available → no heart.
  const [fav, setFav] = useState<boolean | null>(null)
  const [beat] = useState(() => new Animated.Value(1))
  useEffect(() => {
    if (!pingId) return
    let alive = true
    void isFavorite(pingId).then((v) => alive && setFav(v))
    return () => {
      alive = false
    }
  }, [pingId])
  async function toggleFav() {
    if (!pingId || fav === null) return
    const next = !fav
    setFav(next)
    haptic('light')
    if (next) {
      Animated.sequence([
        Animated.timing(beat, { toValue: 1.25, duration: 120, useNativeDriver: true }),
        Animated.timing(beat, { toValue: 1, duration: 160, useNativeDriver: true }),
      ]).start()
    }
    if (!(await setFavorite(pingId, next))) setFav(!next)
  }
  const [removing, setRemoving] = useState(false)
  function askRemove() {
    if (!remove || removing) return
    haptic('light')
    Alert.alert(
      t(remove.mine ? 'notes.delete.mineTitle' : 'notes.delete.theirsTitle'),
      t(remove.mine ? 'notes.delete.mineBody' : 'notes.delete.theirsBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t(remove.mine ? 'notes.delete.mineCta' : 'notes.delete.theirsCta'),
          style: 'destructive',
          onPress: () => {
            setRemoving(true)
            void remove.run().then((ok) => {
              setRemoving(false)
              if (ok) onClose()
              else Alert.alert(t('notes.delete.failed'))
            })
          },
        },
      ],
    )
  }
  async function save() {
    if (saving) return
    setSaving(true)
    try {
      const sharing = require('expo-sharing') as typeof import('expo-sharing')
      const res = await fetch(url)
      if (!res.ok) throw new Error(String(res.status))
      const file = new File(Paths.cache, `recado-${Date.now()}.png`)
      if (file.exists) file.delete()
      file.create()
      await file.write(new Uint8Array(await res.arrayBuffer()))
      haptic('light')
      await sharing.shareAsync(file.uri, { mimeType: 'image/png', UTI: 'public.png', dialogTitle: t('notes.save') })
    } catch {
      Alert.alert(t('notes.saveFailed'))
    }
    setSaving(false)
  }
  // The sheet takes the note's own shape, as big as the space allows.
  const [ratio, setRatio] = useState(0.72)
  const [box, setBox] = useState<{ w: number; h: number } | null>(null)
  const onBox = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout
    setBox({ w: width, h: height })
  }
  const sheetSize = box ? (box.w / box.h > ratio ? { width: box.h * ratio, height: box.h } : { width: box.w, height: box.w / ratio }) : null
  useEffect(() => {
    haptic('light')
    Animated.spring(pop, {
      toValue: 1,
      useNativeDriver: true,
      damping: 15,
      stiffness: 150,
    }).start()
  }, [pop])

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View
        style={[
          styles.backdrop,
          {
            paddingTop: insets.top + sp.sm,
            paddingBottom: insets.bottom + sp.md,
          },
        ]}
      >
        <View style={styles.head}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt style={styles.title} numberOfLines={1}>
              {title}
            </Txt>
            <Txt style={styles.sub} numberOfLines={1}>
              {sub}
            </Txt>
          </View>
          {pingId && fav !== null ? (
            <Pressable
              onPress={() => void toggleFav()}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityState={{ selected: fav }}
              accessibilityLabel={t(fav ? 'notes.unkeep' : 'notes.keep')}
              style={({ pressed }) => [styles.heart, pressed && { opacity: 0.8 }]}
            >
              <Animated.View style={{ transform: [{ scale: beat }] }}>
                <Heart size={20} color={fav ? '#FF6B63' : '#fff'} fill={fav ? '#FF6B63' : 'transparent'} strokeWidth={2.2} />
              </Animated.View>
            </Pressable>
          ) : null}
          {remove ? (
            <Pressable
              onPress={askRemove}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={t(remove.mine ? 'notes.delete.mineCta' : 'notes.delete.theirsCta')}
              style={({ pressed }) => [styles.heart, pressed && { opacity: 0.8 }]}
            >
              {removing ? <ActivityIndicator color="#fff" /> : <Trash2 size={19} color="#fff" strokeWidth={2.2} />}
            </Pressable>
          ) : null}
        </View>

        <View
          style={{
            flex: 1,
            marginHorizontal: sp.lg,
            alignItems: 'center',
            justifyContent: 'center',
          }}
          onLayout={onBox}
        >
          {sheetSize ? (
            <Animated.View
              style={[
                styles.sheet,
                sheetSize,
                {
                  opacity: pop,
                  transform: [
                    {
                      scale: pop.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0.86, 1],
                      }),
                    },
                    {
                      rotate: pop.interpolate({
                        inputRange: [0, 1],
                        outputRange: ['-4deg', '-1deg'],
                      }),
                    },
                  ],
                },
              ]}
            >
              <Image
                source={{ uri: url }}
                style={{ flex: 1 }}
                contentFit="contain"
                transition={180}
                accessibilityLabel={title}
                onLoad={(e) => e.source.width && e.source.height && setRatio(e.source.width / e.source.height)}
              />
            </Animated.View>
          ) : null}
        </View>

        {/* Save on the left, Close on the right (owner, 2026-11-15). No
            "Got it": opening a note already counts as seen. */}
        <View style={styles.bottom}>
          <Pressable
            onPress={() => void save()}
            accessibilityRole="button"
            accessibilityLabel={t('notes.save')}
            style={({ pressed }) => [styles.bottomBtn, styles.bottomGhost, pressed && { opacity: 0.8 }]}
          >
            {saving ? <ActivityIndicator color="#fff" /> : <Download size={18} color="#fff" strokeWidth={2.4} />}
            <Txt style={styles.bottomTxt}>{t('notes.save')}</Txt>
          </Pressable>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t('common.close')}
            style={({ pressed }) => [styles.bottomBtn, { backgroundColor: '#FFFBF2' }, pressed && { opacity: 0.85 }]}
          >
            <X size={18} color="#2B2521" strokeWidth={2.4} />
            <Txt style={[styles.bottomTxt, { color: '#2B2521' }]}>{t('common.close')}</Txt>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(20,16,12,0.92)', gap: sp.lg },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: sp.md,
    paddingHorizontal: sp.lg,
  },
  title: { color: '#fff', fontFamily: fonts.display, fontSize: 22 },
  sub: { color: 'rgba(255,255,255,0.7)', fontSize: 14, marginTop: 2 },
  heart: { width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
  bottom: { flexDirection: 'row', gap: sp.md, marginHorizontal: sp.lg },
  bottomBtn: { flex: 1, height: 52, borderRadius: 26, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  bottomGhost: { backgroundColor: 'rgba(255,255,255,0.16)' },
  bottomTxt: { color: '#fff', fontFamily: fonts.semibold, fontSize: 16 },
  sheet: {
    borderRadius: 18,
    overflow: 'hidden',
    backgroundColor: '#FFFBF2',
  },
})
