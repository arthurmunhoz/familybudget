// Edit-my-info sheet. Only the signed-in user can open this (for their own
// member_profiles row). Handles the avatar (pick → resize → upload to the
// documents bucket), then the fields as grouped rows (components/form) —
// About you / Health / Sizes / Anything else — and upserts the row.
//
// 2026-11 redesign: this was a tall stack of labelled boxes with eight
// accent-filled blood-type chips and permanently visible unit pills. Now:
// compact rows, a picker for blood type, and the unit as a small "lb ⌄" chip.
import { useEffect, useRef, useState } from 'react'
import type React from 'react'
import { ActivityIndicator, Alert, Modal, Platform, StyleSheet, TextInput, View } from 'react-native'
import { Pressable } from '@/components/Pressable'
import { Image } from 'expo-image'
import * as ImagePicker from 'expo-image-picker'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import { File } from 'expo-file-system'
import {
  AlertTriangle,
  Cake,
  Camera,
  Droplet,
  Footprints,
  PersonStanding,
  Phone,
  Ruler,
  Scale,
  Shirt,
  StickyNote,
  X,
} from 'lucide-react-native'

import { supabase } from '@/lib/supabase'
import * as Localization from 'expo-localization'
import { formatDay } from '@/lib/format'
import { fieldsUsed, track } from '@/lib/analytics'
import { PHONE_COUNTRIES, composePhone, defaultPhoneCountry, formatLocalTyping, splitStoredPhone } from '@/lib/phone'
import { useI18n } from '@/hooks/useI18n'
import { useBottomGap } from '@/hooks/useBottomGap'
import { useSheetLift } from '@/hooks/useSheetLift'
import { useTheme, sp, fonts } from '@/theme/theme'
import { Txt } from '@/components/ui'
import { TintButton } from '@/components/TintButton'
import { APP_GRADIENT } from '@/components/home/palette'
import { KeyboardScroll } from '@/components/KeyboardScroll'
import {
  DateRow,
  FormRow,
  FormSection,
  NoteRow,
  NumberBox,
  RowIcon,
  SelectRow,
  TextRow,
  UnitButton,
} from '@/components/form'
import type { MemberProfile, Profile } from '@/lib/types'
import { BLOOD_TYPES, initial as initialOf } from './familyShared'
import {
  cmToFtIn,
  composeHeight,
  composeShoe,
  composeWeight,
  ftInToCm,
  parseHeight,
  parseShoe,
  parseWeight,
  shoeConvert,
  weightConvert,
  type HeightUnit,
  type ShoeGender,
  type ShoeSystem,
  type WeightUnit,
} from './units'

const DEVICE_REGION = Localization.getLocales()[0]?.regionCode ?? null

type Form = {
  avatar_path: string
  birthday: string
  blood_type: string
  phone: string
  height: string
  weight: string
  shoe_size: string
  pants_size: string
  shirt_size: string
  allergies: string
  notes: string
}

/** Random-ish file id for the content-addressed avatar path (no crypto dep). */
function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function emptyForm(p?: MemberProfile): Form {
  return {
    avatar_path: p?.avatar_path ?? '',
    birthday: p?.birthday ?? '',
    blood_type: p?.blood_type ?? '',
    phone: p?.phone ?? '',
    height: p?.height ?? '',
    weight: p?.weight ?? '',
    shoe_size: p?.shoe_size ?? '',
    pants_size: p?.pants_size ?? '',
    shirt_size: p?.shirt_size ?? '',
    allergies: p?.allergies ?? '',
    notes: p?.notes ?? '',
  }
}

// ── Measured-field rows (hoisted to module scope so their TextInputs keep
// focus across parent re-renders). Each seeds from the stored "value + unit"
// string, and pushes a freshly-composed string up on every change. ──────────

function HeightRow({
  label,
  initial,
  metric,
  onChange,
  icon,
}: {
  label: string
  icon?: React.ReactNode
  initial: string
  metric: boolean
  onChange: (v: string) => void
}) {
  const { t } = useI18n()
  const [unit, setUnit] = useState<HeightUnit>(() => parseHeight(initial)?.unit ?? (metric ? 'cm' : 'ftin'))
  const [a, setA] = useState(() => {
    const p = parseHeight(initial)
    if (!p) return ''
    return p.unit === 'cm' ? String(Math.round(p.cm)) : String(cmToFtIn(p.cm).ft)
  })
  const [b, setB] = useState(() => {
    const p = parseHeight(initial)
    return !p || p.unit === 'cm' ? '' : String(cmToFtIn(p.cm).inch)
  })

  function changeA(v: string) {
    setA(v)
    onChange(composeHeight(unit, v, b))
  }
  function changeB(v: string) {
    setB(v)
    onChange(composeHeight(unit, a, v))
  }
  function toggle(u: HeightUnit) {
    if (u === unit) return
    let na: string
    let nb: string
    if (u === 'cm') {
      na = a || b ? String(Math.round(ftInToCm(parseFloat(a) || 0, parseFloat(b) || 0))) : ''
      nb = ''
    } else {
      const cm = parseFloat(a)
      if (isFinite(cm)) {
        const r = cmToFtIn(cm)
        na = String(r.ft)
        nb = String(r.inch)
      } else {
        na = ''
        nb = ''
      }
    }
    setUnit(u)
    setA(na)
    setB(nb)
    onChange(composeHeight(u, na, nb))
  }

  return (
    <FormRow label={label} icon={icon}>
      {unit === 'cm' ? (
        <NumberBox value={a} onChangeText={changeA} width={64} />
      ) : (
        <>
          <NumberBox value={a} onChangeText={changeA} width={40} suffix="ft" />
          <NumberBox value={b} onChangeText={changeB} width={40} suffix="in" />
        </>
      )}
      <UnitButton
        tint={APP_GRADIENT.family[1]}
        title={t('family.unit')}
        value={unit}
        onChange={toggle}
        options={[
          { value: 'ftin', label: 'ft·in' },
          { value: 'cm', label: 'cm' },
        ]}
      />
    </FormRow>
  )
}

function WeightRow({
  label,
  initial,
  metric,
  onChange,
  icon,
}: {
  label: string
  icon?: React.ReactNode
  initial: string
  metric: boolean
  onChange: (v: string) => void
}) {
  const { t } = useI18n()
  const [unit, setUnit] = useState<WeightUnit>(() => parseWeight(initial)?.unit ?? (metric ? 'kg' : 'lb'))
  const [v, setV] = useState(() => (parseWeight(initial) ? String(parseFloat(initial)) : ''))

  function changeV(next: string) {
    setV(next)
    onChange(composeWeight(unit, next))
  }
  function toggle(u: WeightUnit) {
    if (u === unit) return
    const n = parseFloat(v)
    const nv = isFinite(n) ? String(weightConvert(n, unit, u)) : v
    setUnit(u)
    setV(nv)
    onChange(composeWeight(u, nv))
  }

  return (
    <FormRow label={label} icon={icon}>
      <NumberBox value={v} onChangeText={changeV} width={64} />
      <UnitButton
        tint={APP_GRADIENT.family[1]}
        title={t('family.unit')}
        value={unit}
        onChange={toggle}
        options={[
          { value: 'lb', label: 'lb' },
          { value: 'kg', label: 'kg' },
        ]}
      />
    </FormRow>
  )
}

/** The size system someone in this language most likely uses. */
function defaultShoeSystem(lang: string): ShoeSystem {
  if (lang === 'pt') return 'BR'
  if (lang === 'es') return DEVICE_REGION?.toUpperCase() === 'MX' ? 'MX' : 'EU'
  return 'US'
}

// Country and fit are two small pickers side by side ("BR ▾" "Fem. ▾"), not
// one long list repeating every country twice (2026-11-16).
function ShoeRow({
  label,
  initial,
  onChange,
  icon,
}: {
  label: string
  icon?: React.ReactNode
  initial: string
  onChange: (v: string) => void
}) {
  const { t, lang } = useI18n()
  const p0 = parseShoe(initial)
  const [system, setSystem] = useState<ShoeSystem>(p0?.system ?? defaultShoeSystem(lang))
  const [gender, setGender] = useState<ShoeGender>(p0?.gender ?? 'M')
  const [v, setV] = useState(() => (p0 ? String(p0.value) : ''))

  function changeV(next: string) {
    setV(next)
    onChange(composeShoe(system, gender, next))
  }
  function apply(s: ShoeSystem, g: ShoeGender) {
    if (s === system && g === gender) return
    const n = parseFloat(v)
    const conv = isFinite(n) && s !== system ? shoeConvert(n, g, system, s) : null
    const nv = conv != null ? String(conv) : v
    setSystem(s)
    setGender(g)
    setV(nv)
    onChange(composeShoe(s, g, nv))
  }
  const first = defaultShoeSystem(lang)
  const systems = [first, ...(['BR', 'MX', 'EU', 'US', 'UK'] as ShoeSystem[]).filter((s) => s !== first)]
  const tint = APP_GRADIENT.family[1]

  return (
    <FormRow label={label} icon={icon}>
      <NumberBox value={v} onChangeText={changeV} width={52} />
      <UnitButton
        tint={tint}
        title={t('family.shoeSystem')}
        value={system}
        onChange={(s) => apply(s, gender)}
        options={systems.map((s) => ({ value: s, label: s }))}
      />
      <UnitButton
        tint={tint}
        title={t('family.shoeFit')}
        value={gender}
        onChange={(g) => apply(system, g)}
        options={[
          { value: 'M' as ShoeGender, label: t('family.shoeMenFull'), short: t('family.shoeMen') },
          { value: 'W' as ShoeGender, label: t('family.shoeWomenFull'), short: t('family.shoeWomen') },
        ]}
      />
    </FormRow>
  )
}

// The phone: a country pill ("🇺🇸 +1") and the national number. Where the
// NUMBER is from is the person's to say — not the device region, not the app
// language (2026-11-16: a Brazilian in the US has a US number).
function PhoneRow({
  label,
  icon,
  initial,
  onChange,
}: {
  label: string
  icon?: React.ReactNode
  initial: string
  onChange: (v: string) => void
}) {
  const { t, lang } = useI18n()
  const [s0] = useState(() => splitStoredPhone(initial, defaultPhoneCountry(lang, DEVICE_REGION)))
  const [country, setCountry] = useState(s0.country)
  const [local, setLocal] = useState(s0.local)

  function changeLocal(next: string) {
    const v = formatLocalTyping(next, local, country)
    setLocal(v)
    onChange(composePhone(country, v))
  }
  function pick(id: string) {
    const stored = composePhone(id, local.replace(/^\s*\+\d+\s*/, ''))
    setCountry(id)
    setLocal(stored ? splitStoredPhone(stored, id).local : local)
    onChange(stored)
  }
  return (
    <TextRow
      icon={icon}
      label={label}
      accessory={
        <UnitButton
          tint={APP_GRADIENT.family[1]}
          title={t('family.phoneCountry')}
          value={country}
          onChange={pick}
          options={PHONE_COUNTRIES.map((c) => ({ value: c.id, label: `${c.flag}  ${c.id} +${c.cc}`, short: `${c.flag} +${c.cc}` }))}
        />
      }
      value={local}
      onChangeText={changeLocal}
      onBlur={() => {
        const stored = composePhone(country, local)
        const split = stored.startsWith('+') ? splitStoredPhone(stored, country) : null
        if (split) {
          setCountry(split.country)
          setLocal(split.local)
        }
        onChange(stored)
      }}
      keyboardType="phone-pad"
    />
  )
}

export function EditProfile({
  profile,
  mine,
  initialPhoto,
  onClose,
  onSaved,
}: {
  profile: Profile
  mine?: MemberProfile
  initialPhoto: string | null
  onClose: () => void
  onSaved: () => void
}) {
  const { t, lang } = useI18n()
  const { c } = useTheme()
  const bottomGap = useBottomGap(sp.lg)
  // Default unit for empty fields: imperial for English, metric otherwise.
  const metric = lang !== 'en'

  const [form, setForm] = useState<Form>(() => emptyForm(mine))
  // display_name lives on allowed_users, not member_profiles — members can't
  // write that table, so it's saved through the set_display_name RPC (057).
  const [displayName, setDisplayName] = useState(profile.display_name)
  const [photoPreview, setPhotoPreview] = useState<string | null>(initialPhoto)
  const [uploadingPhoto, setUploadingPhoto] = useState(false)
  const [saving, setSaving] = useState(false)

  function set<K extends keyof Form>(k: K, v: string) {
    setForm((f) => ({ ...f, [k]: v }))
  }

  // The photo upload in flight, if any: Save waits for it. On Android a
  // mother picked + cropped a photo, saw nothing change (the old photo stayed,
  // faded, while it uploaded over 4G), tapped Save — and the profile was saved
  // with the OLD photo (owner, 2026-12-18). Now the cropped photo shows at
  // once with a spinner, and Save holds until the upload lands.
  const upload = useRef<Promise<string | null> | null>(null)

  function takePicked(res: ImagePicker.ImagePickerResult) {
    const asset = !res.canceled ? res.assets?.[0] : undefined
    if (!asset) return
    setPhotoPreview(asset.uri)
    setUploadingPhoto(true)
    let job: Promise<string | null> | null = null
    job = (async (): Promise<string | null> => {
      try {
        // Downscale to a small square-ish avatar to keep storage light.
        const manipulated = await ImageManipulator.manipulate(asset.uri).resize({ width: 512 }).renderAsync()
        const saved = await manipulated.saveAsync({ format: SaveFormat.JPEG, compress: 0.8 })
        // Read the resized JPEG's bytes and upload directly (no base64 round-trip).
        const buffer = await new File(saved.uri).arrayBuffer()
        const path = `${profile.household_id}/avatars/${randomId()}.jpg`
        const { error } = await supabase.storage
          .from('documents')
          .upload(path, buffer, { contentType: 'image/jpeg', cacheControl: '604800' })
        if (error) throw error
        set('avatar_path', path)
        return path
      } catch {
        setPhotoPreview(initialPhoto)
        Alert.alert(t('family.photoFailed'))
        return null
      } finally {
        if (upload.current === job) upload.current = null
        setUploadingPhoto(false)
      }
    })()
    upload.current = job
  }

  // Android may destroy the app's activity while the gallery / cropper is in
  // front (low memory): the pick then comes back here, not to the await.
  useEffect(() => {
    if (Platform.OS !== 'android') return
    void ImagePicker.getPendingResultAsync()
      .then((r) => {
        if (r && 'assets' in r) takePicked(r)
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function pickPhoto() {
    if (uploadingPhoto) return
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) {
      Alert.alert(t('family.photoFailed'))
      return
    }
    try {
      takePicked(
        await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsEditing: true,
          aspect: [1, 1],
          quality: 1,
        }),
      )
    } catch {
      // The cropper failed (it used to vanish without a word).
      Alert.alert(t('family.photoFailed'))
    }
  }

  function removePhoto() {
    set('avatar_path', '')
    setPhotoPreview(null)
  }

  async function save() {
    if (saving) return
    setSaving(true)
    const clean = (v: string) => (v.trim() ? v.trim() : null)
    const oldAvatar = mine?.avatar_path ?? null
    // A photo still uploading: wait for it (its path isn't in `form` yet).
    const pending = upload.current
    const uploaded = pending ? await pending : null
    const newAvatar = uploaded ?? clean(form.avatar_path)

    // Name first: if it fails, bail before touching anything else rather than
    // half-saving.
    const dn = displayName.trim()
    if (!dn) {
      setSaving(false)
      Alert.alert(t('onboarding.errYourNameRequired'))
      return
    }
    if (dn !== profile.display_name) {
      const { error: nameErr } = await supabase.rpc('set_display_name', { p_name: dn })
      if (nameErr) {
        setSaving(false)
        Alert.alert(t('family.saveFailed'))
        return
      }
    }

    const { error } = await supabase.from('member_profiles').upsert(
      {
        email: profile.email,
        avatar_path: newAvatar,
        birthday: clean(form.birthday),
        phone: clean(form.phone),
        blood_type: clean(form.blood_type),
        height: clean(form.height),
        weight: clean(form.weight),
        shoe_size: clean(form.shoe_size),
        pants_size: clean(form.pants_size),
        shirt_size: clean(form.shirt_size),
        allergies: clean(form.allergies),
        notes: clean(form.notes),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'email' },
    )
    setSaving(false)
    if (error) {
      Alert.alert(t('family.saveFailed'))
      return
    }
    // Which fields are filled — names only (health/sizes are personal), plus the
    // shoe system and phone country, which say whether those pickers fit people.
    const shoe = clean(form.shoe_size)
    const phone = clean(form.phone)
    track(mine ? 'profile.updated' : 'profile.created', {
      ...fieldsUsed({
        photo: newAvatar,
        birthday: clean(form.birthday),
        phone,
        bloodType: clean(form.blood_type),
        height: clean(form.height),
        weight: clean(form.weight),
        shoe,
        pants: clean(form.pants_size),
        shirt: clean(form.shirt_size),
        allergies: clean(form.allergies),
        notes: clean(form.notes),
      }),
      shoeSystem: shoe ? (shoe.match(/^(BR|MX|US|EU|UK)\b/)?.[1] ?? 'other') : null,
      phoneCode: phone?.match(/^\+(\d{1,3})\b/)?.[1] ?? null,
      renamed: dn !== profile.display_name,
    })
    // Remove the previous photo file if it was replaced or cleared.
    if (oldAvatar && oldAvatar !== newAvatar) {
      await supabase.storage.from('documents').remove([oldAvatar])
    }
    onSaved()
  }

  const { lift, room, clearOfBars, onRootLayout } = useSheetLift()

  // Family's colour (the Home tile's gradient) runs through the sheet: the
  // icon tiles, the photo's fallback and the docked button (2026-11 look,
  // like Pet Care's VisitForm — it used to be a plain grey grouped list).
  const tint = APP_GRADIENT.family[1]
  const icon = (I: Parameters<typeof RowIcon>[0]['Icon']) => <RowIcon Icon={I} tint={tint} />

  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop} onLayout={onRootLayout}>
        <View
          style={[
            styles.sheet,
            { backgroundColor: c.sheet, maxHeight: room * 0.94, marginBottom: lift },
          ]}
        >
          {/* Head: the photo leads (tap to change), the name is typed large
              beside it — no separate "Your name" row. */}
          <View style={styles.head}>
            <Pressable
              onPress={pickPhoto}
              disabled={uploadingPhoto}
              accessibilityRole="button"
              accessibilityLabel={photoPreview ? t('family.changePhoto') : t('family.addPhoto')}
            >
              <View style={[styles.photo, { backgroundColor: tint }]}>
                {photoPreview ? (
                  <Image source={{ uri: photoPreview }} style={styles.photo} contentFit="cover" />
                ) : (
                  <Txt style={{ fontFamily: fonts.display, fontSize: 30, color: '#fff' }}>
                    {initialOf(displayName || profile.display_name)}
                  </Txt>
                )}
                {uploadingPhoto ? (
                  <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.35)', alignItems: 'center', justifyContent: 'center' }]}>
                    <ActivityIndicator color="#fff" />
                  </View>
                ) : null}
              </View>
              <View style={[styles.fab, { backgroundColor: c.text, borderColor: c.sheet }]}>
                <Camera size={13} color={c.sheet} />
              </View>
            </Pressable>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Txt style={[styles.kicker, { color: c.textMuted }]} numberOfLines={1}>
                {t('family.editTitle')}
              </Txt>
              <TextInput
                value={displayName}
                onChangeText={setDisplayName}
                placeholder={t('family.myNameHint')}
                placeholderTextColor={c.textFaint}
                autoCapitalize="words"
                autoCorrect={false}
                maxLength={40}
                returnKeyType="done"
                accessibilityLabel={t('family.myName')}
                style={{ fontFamily: fonts.display, fontSize: 26, lineHeight: 31, color: c.text, padding: 0, marginTop: 2 }}
              />
              <View style={{ flexDirection: 'row', gap: sp.md, marginTop: 4 }}>
                <Pressable onPress={pickPhoto} hitSlop={8} disabled={uploadingPhoto}>
                  <Txt style={{ color: tint, fontFamily: fonts.semibold, fontSize: 13.5 }}>
                    {photoPreview ? t('family.changePhoto') : t('family.addPhoto')}
                  </Txt>
                </Pressable>
                {photoPreview ? (
                  <Pressable onPress={removePhoto} hitSlop={8}>
                    <Txt style={{ color: c.textMuted, fontFamily: fonts.semibold, fontSize: 13.5 }}>
                      {t('family.removePhoto')}
                    </Txt>
                  </Pressable>
                ) : null}
              </View>
            </View>
            <Pressable
              onPress={onClose}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              style={[styles.close, { backgroundColor: c.surface }]}
            >
              <X size={16} color={c.textMuted} />
            </Pressable>
          </View>

          <KeyboardScroll
            style={{ flexGrow: 0, flexShrink: 1 }}
            contentContainerStyle={{ gap: sp.lg, paddingHorizontal: sp.lg, paddingBottom: sp.lg }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <FormSection title={t('family.section.about')}>
              <DateRow
                icon={icon(Cake)}
                label={t('family.birthday')}
                value={form.birthday}
                display={form.birthday ? formatDay(form.birthday) : ''}
                onChange={(v) => set('birthday', v)}
                maximumDate={new Date()}
                wheels
              />
              <PhoneRow icon={icon(Phone)} label={t('family.phone')} initial={form.phone} onChange={(v) => set('phone', v)} />
            </FormSection>

            <FormSection title={t('family.section.health')}>
              <SelectRow
                icon={icon(Droplet)}
                label={t('family.bloodType')}
                value={form.blood_type}
                options={BLOOD_TYPES.map((b) => ({ value: b, label: b }))}
                onChange={(v) => set('blood_type', v)}
                allowNone
              />
              <NoteRow
                icon={icon(AlertTriangle)}
                label={t('family.allergies')}
                value={form.allergies}
                onChangeText={(v) => set('allergies', v)}
              />
            </FormSection>

            <FormSection title={t('family.section.sizes')}>
              <HeightRow icon={icon(Ruler)} label={t('family.height')} initial={form.height} metric={metric} onChange={(v) => set('height', v)} />
              <WeightRow icon={icon(Scale)} label={t('family.weight')} initial={form.weight} metric={metric} onChange={(v) => set('weight', v)} />
              <ShoeRow icon={icon(Footprints)} label={t('family.shoeSize')} initial={form.shoe_size} onChange={(v) => set('shoe_size', v)} />
              <TextRow
                icon={icon(PersonStanding)}
                label={t('family.pantsSize')}
                value={form.pants_size}
                onChangeText={(v) => set('pants_size', v)}
                autoCapitalize="characters"
              />
              <TextRow
                icon={icon(Shirt)}
                label={t('family.shirtSize')}
                value={form.shirt_size}
                onChangeText={(v) => set('shirt_size', v)}
                autoCapitalize="characters"
              />
            </FormSection>

            <FormSection title={t('family.section.notes')}>
              <NoteRow
                icon={icon(StickyNote)}
                label={t('family.notes')}
                placeholder={t('family.notesPlaceholder')}
                value={form.notes}
                onChangeText={(v) => set('notes', v)}
              />
            </FormSection>
          </KeyboardScroll>

          {/* Save — docked, in Family's colour. */}
          <View style={{ paddingHorizontal: sp.lg, paddingTop: sp.sm, paddingBottom: clearOfBars ? sp.md : bottomGap }}>
            <TintButton tint={tint} title={saving ? t('common.saving') : t('common.saveChanges')} onPress={save} disabled={saving} />
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingTop: sp.lg,
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: sp.md, paddingHorizontal: sp.lg, paddingBottom: sp.md },
  photo: { width: 64, height: 64, borderRadius: 32, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  kicker: { fontFamily: fonts.semibold, fontSize: 12, letterSpacing: 1.1, textTransform: 'uppercase' },
  close: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  fab: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
