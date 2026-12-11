import type { WorkspaceMode } from "@agenteschat/client";
import { areasFor, CUSTOM_LOOK, FIRST_AREAS, nextAreas } from "@agenteschat/client/lib/first-areas";
import { ASK_CLIENTS, askPrompt } from "@agenteschat/client/lib/first-ask";
import { MAIL_BRANDS } from "@agenteschat/client/lib/mail";
import { Stack, useLocalSearchParams } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AskAiView, AskListView, AskMarks, MoreAisView } from "@/features/onboarding/AskSheet";
import { appsLine, zoneLabel } from "@/features/onboarding/logic";
import {
  AgentScreen,
  AreaScreen,
  agentWords,
  NameScreen,
  PlanScreen,
  PurposeScreen,
  planWords,
  stepProgress,
} from "@/features/onboarding/screens";
import { areaAgent, type StepApp } from "@/features/onboarding/steps";
import { UsageNote } from "@/features/onboarding/UsageNote";
import { agentLook } from "@/features/shared/logic";
import { useSheet } from "@/features/shared/SheetHost";
import { type HeaderAction, useHeaderActionOptions } from "@/ui/headerActions";
import { router } from "@/ui/navigation";
import { usePreviewLocale } from "./locale";
import { type TourStep, useTour } from "./tour";

/*
 * Measuring builds only: the first run's steps (`OnboardingFlow`) as the same screens (`features/onboarding/screens`)
 * on stand-in data, walked by a script (`agenteschat://preview/onboarding`: android.yml's `screens`): what the
 * workspace is for, picked; its name; the work, with "Ask your AI"'s sheets; the agent met and "Other"'s form; and
 * the plan. Nothing reaches a server.
 */

/** The stand-in workspace, its owner and their work address. */
const ORG = "Acme";
const OWNER = "Ana";
const DOMAIN = "acme.com";
const ZONE = "America/Sao_Paulo";
/** The steps of a team on agentes.chat Cloud. */
const STEPS = ["name", "area", "agent", "plan"] as const;
const AREA = "support" as const;
const APP_AGENT = { color: "sky", eyes: "round", id: "agentes" } as const;

const base = "/preview/onboarding";

/** The first page and the walk: each step pushed over the one before, as the first run pushes them. */
export function PreviewOnboardingStart() {
  usePreviewLocale();
  const { t } = useTranslation();
  const sheet = useSheet();
  const [purpose, setPurpose] = useState<WorkspaceMode | null>(null);
  const claude = ASK_CLIENTS.find((c) => c.id === "claude") ?? ASK_CLIENTS[0];
  const steps: TourStep[] = [
    { name: "purpose", ms: 2500 },
    { name: "purpose-team", ms: 2500, run: () => setPurpose("team") },
    { name: "name", ms: 3000, run: () => router.push(`${base}/name` as never), moves: true },
    { name: "area", ms: 3000, run: () => router.push(`${base}/area` as never), moves: true },
    {
      name: "ask",
      ms: 3500,
      run: () => sheet.open(<AskListView onAi={() => {}} onMoreAi={() => {}} onApp={() => {}} />),
    },
    {
      name: "ask-ai",
      ms: 3500,
      run: () => (claude ? sheet.push(<PreviewAskAi client={claude} />) : undefined),
    },
    { name: "ask-more", ms: 3500, run: () => sheet.push(<MoreAisView onAi={() => {}} />) },
    { name: "ask-closed", ms: 1500, quiet: true, run: () => sheet.close() },
    { name: "agent", ms: 3500, run: () => router.push(`${base}/agent` as never), moves: true },
    // "Other": its agent step pushed as a screen of its own, as the app does from the area step. Not turned on in the
    // screen in view: that redrew its sky in place, and the plan's faces pushed next came out blank on the emulator.
    { name: "agent-custom", ms: 3500, run: () => router.push(`${base}/agent?custom=1` as never), moves: true },
    { name: "plan", ms: 3500, run: () => router.push(`${base}/plan` as never), moves: true },
    { name: "done", ms: 0 },
  ];
  useTour(steps);
  // The app's start: "Sign out" on the bar's left.
  const leave = useMemo<HeaderAction[]>(
    () => [
      {
        icon: "out",
        sf: "rectangle.portrait.and.arrow.right",
        label: t("mobile.org.signOut"),
        text: true,
        onPress: () => {},
      },
    ],
    [t],
  );
  const bar = useHeaderActionOptions({ leftActions: leave });
  return (
    <PurposeScreen
      title={t("onboarding.purpose.title")}
      subtitle={t("mobile.onb.purposeLead", { first: OWNER })}
      agent={APP_AGENT}
      agentMode="idle"
      purpose={purpose}
      onPick={setPurpose}
      you={{ name: OWNER, photo: null }}
      answered={false}
      pending={false}
      onContinue={() => {}}
      footer={<UsageNote />}
    >
      <Stack.Screen options={bar} />
    </PurposeScreen>
  );
}

/** An AI picked in "Ask your AI": its connect guide, the request to copy, the wait. */
function PreviewAskAi({ client }: { client: (typeof ASK_CLIENTS)[number] }) {
  const { t } = useTranslation();
  return (
    <AskAiView
      state={{
        client,
        connected: false,
        url: "https://app.agentes.chat/mcp",
        note: null,
        prompt: askPrompt(t, "team", ORG),
        byPaste: false,
        late: false,
      }}
      copied={false}
      onCopy={() => {}}
      onCopyText={() => {}}
      onOpen={() => {}}
      onTogglePaste={() => {}}
      answer={null}
    />
  );
}

export function PreviewOnboardingName() {
  const { t, i18n } = useTranslation();
  const [name, setName] = useState(ORG);
  return (
    <NameScreen
      progress={stepProgress(t, STEPS, "name")}
      title={t("onboarding.workspace.title")}
      subtitle={t("mobile.onb.nameSeen")}
      agent={APP_AGENT}
      agentMode="idle"
      name={name}
      onName={setName}
      onSubmit={() => {}}
      onContinue={() => {}}
      placeholderSelected
      logo={null}
      onLogo={() => {}}
      zone={zoneLabel(ZONE, i18n.language)}
      onZone={() => {}}
      hint={t("mobile.onb.nameFrom", { domain: DOMAIN })}
      pending={false}
      // A picture of the step, not of the keyboard over it.
      autoFocus={false}
    />
  );
}

export function PreviewOnboardingArea() {
  const { t } = useTranslation();
  return (
    <AreaScreen
      progress={stepProgress(t, STEPS, "area")}
      areas={areasFor(false)}
      working={null}
      onAsk={() => {}}
      onArea={() => {}}
      onOther={() => {}}
      busy={false}
      askMarks={<AskMarks />}
    />
  );
}

/** The catalog's look of an app (`CONNECTOR_BRANDS`), not connected. */
const app = (id: string, label: string, file: string, brandColor: string | null): StepApp => ({
  id,
  label,
  def: { iconUrl: `/connectors/${file}.svg`, brandColor },
  connected: null,
});
const MAILBOX: StepApp = {
  id: "gmail",
  label: "Gmail",
  def: {
    iconUrl: MAIL_BRANDS.gmail?.iconUrl ?? "/connectors/gmail.svg",
    brandColor: MAIL_BRANDS.gmail?.brandColor ?? null,
  },
  connected: null,
};
/** The support agent's apps: the mailbox connected, the rest to connect. */
const APPS: StepApp[] = [
  { ...MAILBOX, connected: { account: `ana@${DOMAIN}`, when: null } },
  app("zendesk", "Zendesk", "zendesk", null),
  app("intercom", "Intercom", "intercom", null),
];
/** "Other"'s apps (`useAgentApps` with none of its own): the mailbox, then the most used ones. */
const SUGGESTED: StepApp[] = [
  MAILBOX,
  app("google-calendar", "Google Calendar", "googlecalendar", "#4285F4"),
  app("google-sheets", "Google Sheets", "googlesheets", "#34A853"),
];

export function PreviewOnboardingAgent() {
  const { t } = useTranslation();
  const custom = useLocalSearchParams<{ custom?: string }>().custom === "1";
  const [form, setForm] = useState({ name: "", does: "" });
  // As the first run draws one being made: its name as typed, the look every new one starts with.
  const agent = custom
    ? { id: "new-agent", name: form.name.trim() || "?", look: agentLook({ appearance: CUSTOM_LOOK }) }
    : areaAgent(AREA);
  const words = agentWords(t, {
    area: custom ? null : AREA,
    name: agent.name,
    org: ORG,
    making: custom,
    does: null,
  });
  return (
    <AgentScreen
      progress={stepProgress(t, STEPS, "agent")}
      agent={agent}
      mode="idle"
      title={words.title}
      lead={words.lead}
      making={custom}
      ready={!custom}
      pending={false}
      onContinue={() => {}}
      label={words.label}
      apps={custom ? SUGGESTED : APPS}
      onConnect={() => {}}
      connecting={null}
      custom={
        custom
          ? {
              name: form.name,
              does: form.does,
              onName: (v) => setForm((f) => ({ ...f, name: v })),
              onDoes: (v) => setForm((f) => ({ ...f, does: v })),
              autoFocus: false,
            }
          : null
      }
    />
  );
}

export function PreviewOnboardingPlan() {
  const { t, i18n } = useTranslation();
  const agent = areaAgent(AREA);
  return (
    <PlanScreen
      progress={stepProgress(t, STEPS, "plan")}
      agent={agent}
      places={nextAreas(false, AREA).slice(0, 4)}
      words={planWords(t, { area: AREA, name: FIRST_AREAS[AREA].name, org: ORG, personal: false, mayPay: true })}
      appsLine={appsLine(t, i18n.language, ["Gmail"])}
      pending={false}
      onEnter={() => {}}
    />
  );
}
