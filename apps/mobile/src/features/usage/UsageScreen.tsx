import type { OrgPlanUsage } from "@agenteschat/client";
import {
  useAiAccounts,
  useApi,
  useComposioUsage,
  usePlanUsage,
  useSettings,
  useUpdateSettings,
  useUsageReport,
  useWorkspaceUsesApi,
} from "@agenteschat/client";
import { composioUsageText, showsComposioUsage } from "@agenteschat/client/lib/composio";
import { formatPercent, formatShortDate, formatTokensShort, formatUsd } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import { groupUsageAccounts } from "@agenteschat/client/lib/plan-usage";
import { parseAmount } from "@agenteschat/client/lib/text";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Pressable, StyleSheet, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { LayoutAnimationConfig } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import {
  Button,
  fieldText,
  MEDIA_ROW,
  MediaRow,
  RefreshControl,
  Segmented,
  SkeletonList,
  Text,
  useTheme,
  useToast,
} from "@/ui";
import { DRAG_DISMISS, KeyboardBar, TOOLBAR_HEIGHT } from "@/ui/auth/AuthScaffold";
import { NavBarScrim, router, useScrolledBar } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { AgentFace } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useColors, useDirectory, useErrorToast, usePullRefresh } from "../shared/hooks";
import { Loaded, PushedHeader } from "../shared/parts";
import { UsageCard } from "./parts";
import { MyUsageCard, PeopleList } from "./people";

/*
 * Uso, as the web's Configurações › IA e uso › Uso (ADR 0063): what bills per use (the API per agent, its spend by
 * kind, the default budget), only once the workspace uses the API (`workspaceUsesApi`), and Composio's calls; then
 * each person's month. Money only where the server sent it. The plan accounts, each with its agents' parts of its
 * windows (`UsageAccountScreen`), are on the AI accounts screen.
 */

export const openAgentUsage = (agentId: string) => router.push(`/agent-usage/${agentId}` as never);

export function UsageScreen({ initialView = "summary" }: { initialView?: "summary" | "people" }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const api = useApi();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const usage = usePlanUsage(orgId);
  const allowed = can(org, "view_usage");
  const usesApi = useWorkspaceUsesApi(orgId);
  const report = useUsageReport(orgId, allowed && usesApi);
  // Calls, not money: every member sees them (ADR 0107 §7).
  const composio = useComposioUsage(orgId);
  // Looking at the plans: their usage is looked up again (it comes back as `machine.updated`).
  useEffect(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId]);
  // Uso › Pessoas (ADR 0141): each person's month for who sees money, else one's own.
  const [picked, setView] = useState<"summary" | "people">(initialView);
  // Each plan account's own use is on its screen (AI accounts): Resumo is only what bills per use and Composio's calls,
  // so with neither there is no Resumo, only the people.
  const summary = usesApi || (composio.data !== undefined && showsComposioUsage(composio.data));
  const view = summary ? picked : "people";
  // The viewer's own logins of one account are one row, as their plans group them.
  const mine = useAiAccounts(orgId);
  // A pull asks the plans for their usage again and reads every card again (the API's report only where it shows).
  const pull = usePullRefresh(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
    return Promise.allSettled([
      usage.refetch(),
      mine.refetch(),
      composio.refetch(),
      ...(allowed && usesApi ? [report.refetch()] : []),
    ]);
  });
  const data = usage.data ? { ...usage.data, accounts: groupUsageAccounts(usage.data.accounts, mine.data) } : undefined;
  // Android's bar takes the bars' tone once the page scrolls under it; in a pane (ADR 0212) the bar is the pane's.
  const onScroll = useScrolledBar(usePane() === null);
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader title={t("settings.section.usage")} solid={false} grouped />
      {/* The default budget's field: Salvar takes the first tap, and the field scrolls clear of the keyboard and its
          bar on both systems (with the keyboard library's provider on, Android no longer resizes the window). */}
      <KeyboardAwareScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        // A drag down the page takes the number pad with it, as every page with a field (as the drag starts on
        // Android, which has no "interactive").
        keyboardDismissMode={DRAG_DISMISS}
        bottomOffset={TOOLBAR_HEIGHT + 24}
        extraKeyboardSpace={TOOLBAR_HEIGHT}
        {...(onScroll ? { onScroll } : {})}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
        contentContainerStyle={[styles.in, { paddingBottom: insets.bottom + 24 }]}
      >
        {summary ? (
          <Segmented
            value={view}
            onChange={(v) => setView(v === "people" ? "people" : "summary")}
            items={[
              { key: "summary", label: t("peopleUsage.tabs.summary") },
              { key: "people", label: allowed ? t("peopleUsage.tabs.people") : t("peopleUsage.tabs.mine") },
            ]}
          />
        ) : null}
        {/* A view switched to, or numbers that came in, fade in; what is here when the screen opens just shows. */}
        <LayoutAnimationConfig skipEntering>
          {view === "people" ? <Loaded>{allowed ? <PeopleList /> : <MyUsageCard />}</Loaded> : null}
          {view === "people" ? null : usage.isLoading ? <SkeletonList rows={3} /> : null}
          {view === "people" ? null : !usage.isLoading && !data ? (
            <LoadFailed onRetry={() => void usage.refetch()} />
          ) : null}
          {data && view === "summary" ? (
            <Loaded>
              <View style={styles.stack}>{usesApi ? <ApiCard data={data} /> : null}</View>
            </Loaded>
          ) : null}
          {view === "summary" && composio.data && showsComposioUsage(composio.data) ? (
            <UsageCard icon="chart" title={composioUsageText(t, i18n.language, composio.data)}>
              {null}
            </UsageCard>
          ) : null}
          {view === "summary" && allowed && usesApi && report.data ? (
            <UsageCard icon="chart" title={t("settings.usageTitle")}>
              <Text variant="small" tone="muted">
                {t("settings.usageTotal", {
                  amount: formatUsd(i18n.language, report.data.totalUsd),
                  since: formatShortDate(i18n.language, report.data.since),
                })}
              </Text>
              <View>
                {report.data.byKind.map((k, i) => (
                  <View
                    key={k.kind}
                    style={[styles.kind, i > 0 && { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth }]}
                  >
                    <Text variant="subhead" tone="ink" numberOfLines={1} style={styles.grow}>
                      {t(`settings.kinds.${k.kind}`)}
                    </Text>
                    <Text variant="small" tone="muted" style={styles.tabular}>
                      {t("settings.usageCalls", { count: k.calls })}
                    </Text>
                    <Text variant="subhead" tone="ink2" style={[styles.tabular, styles.amount]}>
                      {formatUsd(i18n.language, k.costUsd)}
                    </Text>
                  </View>
                ))}
                {report.data.personalCostUsd !== undefined && (
                  <View style={styles.kind}>
                    <Text variant="subhead" tone="ink" style={styles.grow}>
                      {t("settings.usagePersonal")}
                    </Text>
                    <Text variant="subhead" tone="ink2" style={[styles.tabular, styles.amount]}>
                      {formatUsd(i18n.language, report.data.personalCostUsd)}
                    </Text>
                  </View>
                )}
              </View>
            </UsageCard>
          ) : null}
          {view === "summary" && allowed && usesApi ? <DefaultBudgetCard /> : null}
        </LayoutAnimationConfig>
      </KeyboardAwareScrollView>
      <NavBarScrim color={c.grouped} />
      {/* iOS's number pad has no return key: Done over it closes it. Android's has its own done key. */}
      <KeyboardBar arrows={false} />
    </View>
  );
}

/** The API per agent: its tokens, its share of its budget and (with money) what it spent of it. */
function ApiCard({ data }: { data: OrgPlanUsage }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const c = useColors();
  if (data.api.length === 0) return null;
  return (
    <UsageCard icon="lock" title={t("usageViews.api.title")}>
      <View>
        {data.api.map((a, i) => {
          const name = dir.agentById.get(a.agentId)?.name ?? a.name;
          return (
            <Pressable
              key={a.agentId}
              onPress={() => openAgentUsage(a.agentId)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.api,
                i > 0 && { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth },
                pressed && styles.pressed,
              ]}
            >
              {/* The face on the name's line, the numbers under them at the row's width: never a column beside them. */}
              <MediaRow
                size="row"
                face={<AgentFace agentId={a.agentId} size={MEDIA_ROW.row.face} live={false} />}
                name={name}
              >
                <View>
                  <Text variant="small" tone="muted" style={styles.tabular}>
                    {`${t("usageViews.tokens", { tokens: formatTokensShort(t, i18n.language, a.tokens) })} · ${t("usageViews.budgetShare", { percent: formatPercent(i18n.language, a.budgetPercent) })}`}
                  </Text>
                  {a.costUsd !== undefined && a.budgetUsd !== undefined ? (
                    <Text variant="small" tone="muted" style={styles.tabular}>
                      {t(a.budgetIsDefault ? "settings.usageAgentLineDefault" : "settings.usageAgentLine", {
                        spent: formatUsd(i18n.language, a.costUsd),
                        budget: formatUsd(i18n.language, a.budgetUsd),
                      })}
                    </Text>
                  ) : null}
                </View>
              </MediaRow>
            </Pressable>
          );
        })}
      </View>
    </UsageCard>
  );
}

/** The budget of every agent without its own (the web's card); members only ever see percentages of it. */
function DefaultBudgetCard() {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const settings = useSettings(orgId);
  const update = useUpdateSettings(orgId);
  const toast = useToast();
  const failed = useErrorToast();
  const { colors: c, shadows } = useTheme();
  const editable = can(org, "configure");
  const saved = settings.data?.defaultAgentBudgetUsd;
  const number = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);
  // What the person typed, until it saves; the saved amount otherwise. A refusal keeps what they typed.
  const [typed, setTyped] = useState<string | null>(null);
  const value = typed ?? (saved === undefined ? "" : number.format(saved));
  const amount = parseAmount(value);
  const invalid = value.trim() !== "" && !(amount > 0);
  const dirty = saved !== undefined && amount > 0 && amount !== saved;
  const save = () => {
    if (!dirty || update.isPending) return;
    // The number pad has no return key of its own: saving puts it away.
    Keyboard.dismiss();
    update.mutate(
      { defaultAgentBudgetUsd: amount },
      {
        onSuccess: () => {
          setTyped(null);
          toast({ title: t("settings.defaultBudgetSaved"), icon: "check" });
        },
        onError: failed,
      },
    );
  };
  return (
    <UsageCard icon="lock" title={t("settings.defaultBudgetTitle")}>
      <View style={styles.budget}>
        <Text variant="small" tone="ink2" style={styles.bold}>
          {t("settings.defaultBudget")}
        </Text>
        <TextInput
          value={value}
          onChangeText={setTyped}
          keyboardType="decimal-pad"
          returnKeyType="done"
          editable={editable && saved !== undefined}
          accessibilityLabel={t("settings.defaultBudget")}
          style={[styles.input, { color: c.ink, backgroundColor: c.bg, boxShadow: `${shadows.e1}, ${shadows.top}` }]}
        />
        <Text variant="small" tone={invalid ? "danger" : "muted"}>
          {invalid ? t("agent.budgetInvalid") : t("settings.defaultBudgetHelp")}
        </Text>
        {editable ? (
          <View style={styles.start}>
            <Button
              size="sm"
              variant="primary"
              label={t("common.save")}
              disabled={!dirty}
              loading={update.isPending}
              onPress={save}
            />
          </View>
        ) : null}
      </View>
    </UsageCard>
  );
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.6 },
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 8, gap: 14 },
  // The page's own gap, for the cards that fade in together.
  stack: { gap: 14 },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  // Narrower than the web's row: the tokens and the budget's share on one line under the name, the spend under it.
  api: { paddingVertical: 10 },
  kind: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10 },
  amount: { minWidth: 64, textAlign: "right" },
  budget: { gap: 6 },
  input: { minHeight: 46, borderRadius: 13, paddingHorizontal: 14, paddingVertical: 10, ...fieldText("body") },
  start: { alignSelf: "flex-start", marginTop: 4 },
});
