// Settings › Family — ONE card for everything about your family (owner,
// 2026-11: "My families" and the old members/code section repeated each
// other). Top to bottom:
//   · the active family: its name (no tile — the screen has enough colour) + "2 of 12 members"
//   · its members, one row each: "You" after your name, an Owner tag or (for
//     owners) a remove button on the right; the Plus nudge for free owners
//   · the invite code as a dashed "ticket", a full-width Share and a quiet
//     "New code" (members see who to ask instead)
//   · other families you belong to — tap to switch
//   · "Add another family" → /families (join / create and the rules live
//     there — owner, 2026-11: too much for Settings), then Leave this one
// Switching re-renders the whole card for the new family (AuthProvider moves
// profile.household_id first, see lib/households.ts).
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { ChevronsUpDown, Crown, House, Pencil, RefreshCw, Share2, UserRound, X } from "lucide-react-native";

import { Pressable } from "@/components/Pressable";
import { Card, Txt } from "@/components/ui";
import { SelectSheet } from "@/components/form";
import { CURRENCIES, useCurrency } from "@/lib/currency";
import { saveFamilyCurrency } from "@/lib/familyCurrency";
import type { TKey } from "@/lib/i18n";
import { formatMoneyIn } from "@/lib/format";
import { shareInvite } from "@/lib/invite";
import { useI18n } from "@/hooks/useI18n";
import { useAuth } from "@/lib/auth";
import { MEMBER_LIMIT_PLUS, memberLimit, usePlus } from "@/lib/plus";
import { supabase } from "@/lib/supabase";
import { fonts, radius, sp, useTheme } from "@/theme/theme";
import { FamilySwitcher, NameSheet } from "./MyHouseholds";
import { renameHousehold } from "@/lib/households";
import { APP_GRADIENT } from "@/components/home/palette";

interface Member {
  email: string;
  display_name: string;
  role: string;
}

export function FamilySection({ highlight = false }: { highlight?: boolean }) {
  const { c } = useTheme();
  const { t } = useI18n();
  const { profile, refreshProfile } = useAuth();
  const { isPlus, isFree } = usePlus();
  const limit = memberLimit(isPlus);
  const isOwner = profile?.role === "owner";
  const hid = profile?.household_id ?? null;
  const [name, setName] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [code, setCode] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  // Which name is being edited: the family's (owner) or your own.
  const [editing, setEditing] = useState<"family" | "me" | null>(null);

  const load = useCallback(async () => {
    if (!hid) return;
    // Members come from household_members (migration 099): someone whose
    // ACTIVE household is another one still belongs here.
    const [h, m] = await Promise.all([
      supabase.from("households").select("name").eq("id", hid).maybeSingle(),
      supabase
        .from("household_members")
        .select("email, display_name, role")
        .eq("household_id", hid)
        .order("display_name"),
    ]);
    let rows =
      (m.data as
        | { email: string; display_name: string | null; role: string }[]
        | null) ?? [];
    if (m.error) {
      const legacy = await supabase
        .from("allowed_users")
        .select("email, display_name, role")
        .eq("household_id", hid)
        .order("display_name");
      rows = (legacy.data as typeof rows | null) ?? [];
    }
    setName((h.data as { name?: string } | null)?.name ?? null);
    setMembers(
      rows.map((r) => ({
        ...r,
        display_name: r.display_name || r.email.split("@")[0],
      })),
    );
  }, [hid]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch
    void load();
  }, [load]);

  // `hid` too: switching between two families you own needs the other code.
  useEffect(() => {
    if (!isOwner) return;
    void supabase
      .rpc("get_join_code")
      .then(({ data }) => setCode(typeof data === "string" ? data : null));
  }, [isOwner, hid]);
  const shownCode = isOwner ? code : null;

  async function shareCode() {
    if (!shownCode) return;
    await shareInvite(t, shownCode, "settings");
  }

  function rotate() {
    Alert.alert(t("household.rotateTitle"), t("household.rotateConfirm"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("household.rotate"),
        style: "destructive",
        onPress: async () => {
          setRotating(true);
          const { data, error } = await supabase.rpc("rotate_join_code");
          setRotating(false);
          if (error || typeof data !== "string") {
            Alert.alert(t("household.rotateError"));
            return;
          }
          setCode(data);
        },
      },
    ]);
  }

  function removeMember(m: Member) {
    Alert.alert(
      t("household.removeMember"),
      t("household.removeConfirm", { name: m.display_name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("common.remove"),
          style: "destructive",
          onPress: async () => {
            const { error } = await supabase.rpc("remove_member", {
              p_email: m.email,
            });
            if (error) {
              Alert.alert(t("household.removeError"));
              return;
            }
            void load();
          },
        },
      ],
    );
  }

  // Hand the family over (migration 115): the member becomes the owner, you
  // become a member. Plus billing doesn't move.
  function makeOwner(m: Member) {
    Alert.alert(
      t("household.transferTitle", { name: m.display_name }),
      t("household.transferBody", { name: m.display_name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("household.transferCta"),
          onPress: async () => {
            const { error } = await supabase.rpc("transfer_ownership", {
              p_email: m.email,
            });
            if (error) {
              const msg = error.message ?? "";
              Alert.alert(
                msg.includes("plus_owner")
                  ? t("household.transferPlusOwner")
                  : msg.includes("Could not find the function")
                    ? t("household.transferUnavailable")
                    : t("household.transferError"),
              );
              return;
            }
            await refreshProfile();
            void load();
          },
        },
      ],
    );
  }

  async function saveFamilyName(n: string) {
    if (!hid) return;
    try {
      await renameHousehold(hid, n);
    } catch {
      throw new Error(t("household.renameFamilyError"));
    }
    setName(n);
    setEditing(null);
  }

  // display_name lives on allowed_users (mirrored to every membership); members
  // can't write it, so it goes through set_display_name (057). refreshProfile
  // re-reads the members list too, so Family, Nudges and Home show it at once.
  async function saveMyName(n: string) {
    const { error } = await supabase.rpc("set_display_name", { p_name: n });
    if (error) throw new Error(t("household.yourNameError"));
    await refreshProfile();
    setEditing(null);
    void load();
  }

  const currency = useCurrency();
  const [pickingCurrency, setPickingCurrency] = useState(false);
  // A phone from a country outside the list still shows its own.
  const currencies = CURRENCIES.includes(currency)
    ? CURRENCIES
    : [currency, ...CURRENCIES];
  const currencyName = (code: string) =>
    CURRENCIES.includes(code) ? t(`currency.${code}` as TKey) : code;

  async function pickCurrency(code: string) {
    setPickingCurrency(false);
    if (!hid || !code || code === currency) return;
    try {
      await saveFamilyCurrency(hid, code);
    } catch {
      Alert.alert(t("household.currencyError"));
    }
  }

  const title = name ?? t("household.title");
  const meta = t("household.memberCount", {
    count: members.length,
    max: limit,
  });
  const me = profile?.email;

  return (
    <View style={{ gap: sp.sm }}>
      <Txt style={[s.label, { color: c.textMuted }]}>
        {t("household.title")}
      </Txt>
      <Card
        style={{
          padding: 0,
          overflow: "hidden",
          ...(highlight ? { borderWidth: 2, borderColor: c.accent } : {}),
        }}
      >
        {/* the active family: name big, how full it is under it */}
        <View style={s.head}>
          <View style={s.nameRow}>
            <Txt
              numberOfLines={1}
              style={{
                fontFamily: fonts.display,
                fontSize: 24,
                lineHeight: 30,
                color: c.text,
                flexShrink: 1,
              }}
            >
              {title}
            </Txt>
            {isOwner && name ? (
              <Pressable
                onPress={() => setEditing("family")}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={t("household.renameFamily")}
                style={({ pressed }) => [
                  s.remove,
                  { backgroundColor: c.surface2, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Pencil size={14} color={c.textMuted} />
              </Pressable>
            ) : null}
          </View>
          <Txt variant="faint" numberOfLines={1} style={{ fontSize: 13.5 }}>
            {meta}
          </Txt>
        </View>

        {/* members — one row each, role / remove on the right */}
        <View style={{ paddingHorizontal: sp.md, paddingBottom: sp.sm }}>
          {members.map((m, i) => (
            <View
              key={m.email}
              style={[
                s.member,
                i > 0
                  ? {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: c.border,
                    }
                  : null,
              ]}
            >
              <Initials name={m.display_name} />
              <Pressable
                onPress={m.email === me ? () => setEditing("me") : undefined}
                disabled={m.email !== me}
                accessibilityRole={m.email === me ? "button" : undefined}
                accessibilityLabel={
                  m.email === me ? t("household.editYourName") : undefined
                }
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  opacity: pressed ? 0.6 : 1,
                })}
              >
                <Txt
                  numberOfLines={1}
                  style={{ fontFamily: fonts.semibold, color: c.text }}
                >
                  {m.display_name}
                  {m.email === me ? (
                    <Txt style={{ fontFamily: fonts.body, color: c.textFaint }}>
                      {"  " + t("household.you")}
                    </Txt>
                  ) : null}
                </Txt>
                <Txt variant="faint" style={{ fontSize: 12 }} numberOfLines={1}>
                  {m.email === me ? t("household.tapToEditName") : m.email}
                </Txt>
              </Pressable>
              {m.role === "owner" ? (
                <View style={[s.ownerTag, { backgroundColor: c.accentSoft }]}>
                  <Crown size={12} color={c.accent} />
                  <Txt
                    style={{
                      color: c.accent,
                      fontFamily: fonts.semibold,
                      fontSize: 11.5,
                    }}
                  >
                    {t("household.owner")}
                  </Txt>
                </View>
              ) : isOwner ? (
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Pressable
                    onPress={() => makeOwner(m)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t("household.transferCta")}
                    style={({ pressed }) => [
                      s.remove,
                      {
                        backgroundColor: c.surface2,
                        opacity: pressed ? 0.6 : 1,
                      },
                    ]}
                  >
                    <Crown size={14} color={c.textMuted} />
                  </Pressable>
                  <Pressable
                    onPress={() => removeMember(m)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t("household.removeMember")}
                    style={({ pressed }) => [
                      s.remove,
                      {
                        backgroundColor: c.surface2,
                        opacity: pressed ? 0.6 : 1,
                      },
                    ]}
                  >
                    <X size={15} color={c.textMuted} />
                  </Pressable>
                </View>
              ) : null}
            </View>
          ))}
          {/* The DB trigger is the real cap (migration 059); this is the pitch. */}
          {isOwner && isFree ? (
            <Pressable
              onPress={() => router.push("/paywall")}
              hitSlop={6}
              style={{ paddingTop: sp.xs, paddingBottom: sp.xs }}
            >
              <Txt
                style={{
                  color: c.accent,
                  fontFamily: fonts.semibold,
                  fontSize: 13.5,
                }}
              >
                {t("household.upgradeForMembers", { max: MEMBER_LIMIT_PLUS })}
              </Txt>
            </Pressable>
          ) : null}
        </View>

        {/* the family's currency: the owner changes it, members see it */}
        <Pressable
          onPress={() => setPickingCurrency(true)}
          disabled={!isOwner}
          accessibilityRole={isOwner ? "button" : undefined}
          style={({ pressed }) => [
            s.currency,
            { borderTopColor: c.border, opacity: pressed ? 0.6 : 1 },
          ]}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt style={{ fontFamily: fonts.semibold, color: c.text }}>
              {t("household.currency")}
            </Txt>
            <Txt variant="faint" style={{ fontSize: 12 }}>
              {t(isOwner ? "household.currencyHint" : "household.currencyOwner")}
            </Txt>
          </View>
          <Txt style={{ color: isOwner ? c.accent : c.textMuted, fontFamily: fonts.semibold }}>
            {currencyName(currency)}
          </Txt>
          {isOwner ? <ChevronsUpDown size={15} color={c.accent} /> : null}
        </Pressable>

        {/* invite code: a ticket you hand out */}
        <View style={[s.block, { borderTopColor: c.border }]}>
          <Txt style={[s.label, { color: c.textMuted }]}>
            {t("household.inviteCode")}
          </Txt>
          {isOwner ? (
            <>
              <View
                style={[
                  s.ticket,
                  {
                    borderColor: c.accent + "66",
                    backgroundColor: c.accentSoft,
                  },
                ]}
              >
                <Txt
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  selectable
                  style={{
                    fontSize: 28,
                    letterSpacing: 6,
                    fontFamily: fonts.semibold,
                    color: c.text,
                    textAlign: "center",
                  }}
                >
                  {shownCode ?? "· · · · · · · ·"}
                </Txt>
              </View>
              <Txt
                variant="faint"
                style={{ fontSize: 13.5, textAlign: "center" }}
              >
                {t("household.inviteHintNamed", { name: title })}
              </Txt>
              <Pressable
                onPress={shareCode}
                disabled={!shownCode}
                accessibilityRole="button"
                style={({ pressed }) => [
                  s.share,
                  {
                    backgroundColor: c.action,
                    opacity: !shownCode ? 0.5 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Share2 size={17} color={c.onAction} />
                <Txt
                  style={{
                    color: c.onAction,
                    fontFamily: fonts.semibold,
                    fontSize: 15.5,
                  }}
                >
                  {t("household.shareCode")}
                </Txt>
              </Pressable>
              <Pressable
                onPress={rotate}
                disabled={rotating}
                accessibilityRole="button"
                hitSlop={6}
                style={({ pressed }) => [
                  s.rotate,
                  { opacity: rotating ? 0.5 : pressed ? 0.55 : 1 },
                ]}
              >
                {rotating ? (
                  <ActivityIndicator size="small" color={c.textMuted} />
                ) : (
                  <RefreshCw size={14} color={c.textMuted} />
                )}
                <Txt
                  style={{
                    color: c.textMuted,
                    fontFamily: fonts.semibold,
                    fontSize: 13.5,
                  }}
                >
                  {t("household.newCode")}
                </Txt>
              </Pressable>
            </>
          ) : (
            <Txt variant="faint" style={{ fontSize: 14 }}>
              {t("household.notOwnerHint")}
            </Txt>
          )}
        </View>

        {/* other families (switch), "Add another family", leave */}
        <FamilySwitcher />
      </Card>

      <SelectSheet
        visible={pickingCurrency}
        title={t("household.currency")}
        value={currency}
        options={currencies.map((code) => ({
          value: code,
          label: currencyName(code),
          hint: formatMoneyIn(1234.5, code),
        }))}
        onPick={(code) => void pickCurrency(code)}
        onClose={() => setPickingCurrency(false)}
      />
      {editing === "family" && name ? (
        <NameSheet
          icon={<House size={24} color="#fff" />}
          fieldIcon={<House size={18} color={APP_GRADIENT.family[1]} />}
          title={t("household.renameFamily")}
          hint={t("household.renameFamilyHint")}
          initial={name}
          placeholder={t("households.namePlaceholder")}
          onClose={() => setEditing(null)}
          onSave={saveFamilyName}
        />
      ) : null}
      {editing === "me" && profile ? (
        <NameSheet
          icon={<UserRound size={24} color="#fff" />}
          fieldIcon={<UserRound size={18} color={APP_GRADIENT.family[1]} />}
          title={t("household.yourName")}
          hint={t("household.yourNameHint")}
          initial={profile.display_name ?? ""}
          placeholder={t("household.yourName")}
          onClose={() => setEditing(null)}
          onSave={saveMyName}
        />
      ) : null}
    </View>
  );
}

/** Initials on a soft accent circle, for the member list. */
function Initials({ name }: { name: string }) {
  const { c } = useTheme();
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const ini =
    (
      (parts[0]?.[0] ?? "") +
      (parts.length > 1 ? parts[parts.length - 1][0] : "")
    ).toUpperCase() || "?";
  return (
    <View
      style={{
        width: 40,
        height: 40,
        borderRadius: 20,
        backgroundColor: c.accentSoft,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Txt
        style={{ fontFamily: fonts.semibold, fontSize: 14, color: c.accent }}
      >
        {ini}
      </Txt>
    </View>
  );
}

const s = StyleSheet.create({
  label: {
    fontFamily: fonts.semibold,
    fontSize: 12,
    letterSpacing: 1.1,
    textTransform: "uppercase",
    paddingHorizontal: 2,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: sp.sm,
  },
  head: {
    paddingHorizontal: sp.md,
    paddingTop: sp.lg,
    paddingBottom: sp.sm,
    gap: 2,
  },
  member: {
    flexDirection: "row",
    alignItems: "center",
    gap: sp.md,
    paddingVertical: 12,
  },
  currency: {
    flexDirection: "row",
    alignItems: "center",
    gap: sp.sm,
    paddingHorizontal: sp.md,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  ownerTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  remove: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  block: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: sp.md,
    paddingTop: sp.md + 2,
    paddingBottom: sp.sm,
    gap: sp.md,
  },
  ticket: {
    height: 68,
    justifyContent: "center",
    paddingHorizontal: sp.lg,
    borderRadius: 18,
    borderWidth: 1.5,
    borderStyle: "dashed",
  },
  share: {
    height: 50,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: radius.pill,
  },
  rotate: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 4,
    alignSelf: "center",
  },
});
