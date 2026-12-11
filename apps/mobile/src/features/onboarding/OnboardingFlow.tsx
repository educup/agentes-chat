import type { Agent, FirstAgentOption, Me } from "@agenteschat/client";
import {
  addDm,
  keys,
  meQuery,
  useApi,
  useAuthConfig,
  useFirstAgents,
  useFirstDeliveryRow,
  usePickFirstAgent,
  useStartFirstAgent,
} from "@agenteschat/client";
import { errorCode } from "@agenteschat/client/lib/errors";
import {
  areaAgentInput,
  areasFor,
  CUSTOM_AREA,
  CUSTOM_LOOK,
  FIRST_AREAS,
  type FirstArea,
  isFirstArea,
  nextAreas,
  openAreaRoutine,
} from "@agenteschat/client/lib/first-areas";
import { firstName, toYmd } from "@agenteschat/client/lib/format";
import { settingUp } from "@agenteschat/client/lib/guards";
import { landingOf, type OnboardingStepId, type PhoneStep, phoneRail } from "@agenteschat/client/lib/onboarding";
import { can } from "@agenteschat/client/lib/permissions";
import { finishOnboarding, isRightHand, RIGHT_HAND_DEFAULT } from "@agenteschat/client/lib/right-hand";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import * as ImagePicker from "expo-image-picker";
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams } from "expo-router";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackHandler, Platform, Pressable, StyleSheet, View } from "react-native";
import { LayoutAnimationConfig } from "react-native-reanimated";
import { signOut } from "@/features/account";
import { markArrival } from "@/features/arrival/marker";
import { agentLook } from "@/features/shared/logic";
import { analytics } from "@/lib/analytics";
import { paysHere } from "@/lib/store";
import { SettingUpOrg, useOrgGate } from "@/providers/org";
import { Button, LineIcon, Text, useTheme } from "@/ui";
import { AuthLink } from "@/ui/auth/AuthLink";
import { AuthScaffold, CENTER } from "@/ui/auth/AuthScaffold";
import { type HeaderAction, useHeaderActionOptions } from "@/ui/headerActions";
import { goBack, router } from "@/ui/navigation";
import { confirmationSentTo, forgetConfirmationSent } from "../auth/confirmation";
import { type ConnectFormParams, ConnectFormScreen } from "../connectors/ConnectForm";
import { useConnectNow } from "../connectors/connect";
import { ConnectHereContext } from "../connectors/connect-here";
import { isStill, STILL_PARAM, stillHref } from "../links/landing";
import { chatHref } from "../links/logic";
import { openWebPath } from "../links/open-web";
import { ZoneSheet } from "../me/AccountPage";
import { PHOTO_MAX_BASE64, photoContentType } from "../me/logic";
import { chooseAction } from "../settings/parts";
import { successHaptic } from "../shared/parts";
import { usePersonPhoto } from "../shared/photo";
import { SheetHostProvider } from "../shared/SheetHost";
import { AskMarks, useAskSheet } from "./AskSheet";
import { type AgentApp, useAgentApps, useAppsState, useConnectMailbox } from "./agent-apps";
import { ConfirmEmailScreen, sendConfirmationLink } from "./ConfirmEmail";
import {
  endOnboarding,
  isRootPage,
  nextStep,
  onboardingNow,
  type PushedStep,
  stepHref,
  stepsBetween,
  updateOnboarding,
  useOnboardingDraft,
} from "./draft";
import { appsLine, orgNameFromEmail, phoneTimezone, stepFailedText, workspaceAnswer, zoneLabel } from "./logic";
import {
  AgentScreen,
  AreaScreen,
  agentWords,
  NameScreen,
  PlanScreen,
  PurposeScreen,
  planWords,
  stepProgress,
} from "./screens";
import type { StepAgent } from "./steps";
import { UsageNote } from "./UsageNote";

/**
 * The first run on the phone, signed in with no workspace to open yet (ADR 0162, the web's rail of ADR 0264's
 * addendum), each step a screen of its own pushed over the one before (the system's back, its button and the edge
 * swipe, goes to the step before). First what the workspace is for (ADR 0159): "For me" makes a personal workspace at
 * once, named in the person's language with the phone's time zone; a company or team names it first (its logo beside
 * the name, its time zone in one line). Then the work its first agent does: one of the areas, "Other" (an agent the
 * person makes), or the person's own AI suggesting it (or agents brought from another app); meeting that agent, with
 * the apps it works in to connect; and, on agentes.chat Cloud, the plan it waits for, in words only (App Store
 * 3.1.1). Where a visit stands is read from the workspace's data, so one left at any step (here or on the web) resumes
 * there, never a second one, with the steps before it under it. It opens in #general, or in the right hand's DM when
 * the plan was left for the web, and its screens leave with it.
 * Nothing destructive lives here: leaving the account is a quiet "Sign out" on the first page's bar, deleting it stays on
 * the website. The root layout pushes the first page (`/onboarding`) and starts the answers the steps share
 * (`draft.ts`): opened from Add workspace (ADR 0154) the first page's back goes back there, and the workspace the
 * person is still in is named on it; as the app's start it has nothing under it to go back to.
 */
export function OnboardingPage({ step: pushed }: { step?: PushedStep | null }) {
  const first = pushed === undefined;
  const params = useLocalSearchParams();
  // A visit picked up again pushes its earlier steps in place (no slide), several at once: each drops that mark once it
  // is the step on screen (the params set are the focused screen's), so going back from it slides as from any step.
  const still = isStill(params);
  useFocusEffect(
    useCallback(() => {
      if (!still) return;
      const frame = requestAnimationFrame(() => router.setParams({ [STILL_PARAM]: undefined }));
      return () => cancelAnimationFrame(frame);
    }, [still]),
  );
  const root = first && isRootPage(params);
  // Opened with no first run under way (its address on its own, or a step the phone doesn't have): nothing to answer.
  const [orphan] = useState(() => onboardingNow() === null || pushed === null);
  useEffect(() => {
    if (orphan) goBack();
    // Product analytics: the first run's start, on its first page (its steps are its screens' views).
    else if (first) analytics.track("onboarding_started");
  }, [orphan, first]);
  // The first page ends the answers as it leaves the stack: the workspace opening takes it down, or the system's back
  // goes where the first run was opened from (Add workspace), which is told it was left.
  const flow = useRef(first ? onboardingNow()?.id : undefined);
  useEffect(
    () => () => {
      if (flow.current === undefined) return;
      const ended = endOnboarding(flow.current);
      if (ended && !ended.finishing) ended.leave?.();
    },
    [],
  );
  // Android's back on the app's start leaves the app, as on any first screen: there is nothing under it to show.
  useFocusEffect(
    useCallback(() => {
      if (!root || Platform.OS !== "android") return;
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        BackHandler.exitApp();
        return true;
      });
      return () => sub.remove();
    }, [root]),
  );
  if (orphan) return null;
  return <FirstRun pushed={pushed ?? undefined} root={root} />;
}

/**
 * The first run, after "check your inbox" for an address never confirmed (ADR 0006, addendum 2026-11-22). The workspace
 * being set up is the current one for the app's own sheets opened from a step (connecting an app), whose routine is
 * made for the first agent with its first run left for the first delivery (`ConnectHere`).
 */
function FirstRun({ pushed, root }: { pushed: PushedStep | undefined; root: boolean }) {
  const me = useQuery(meQuery(useApi())).data;
  const draft = useOnboardingDraft();
  const orgId = draft?.created?.orgId ?? me?.organizations.find(settingUp)?.id ?? null;
  const delivery = useFirstDeliveryRow(orgId ?? "", orgId !== null);
  const agentId = delivery.data?.agentId;
  const here = useMemo(
    () => ({
      ...(agentId ? { agentId } : {}),
      firstRunLater: true,
      // A key or a server's question: the first run's own screen, over its step, in the workspace being set up.
      openForm: (params: Record<string, string | undefined>) =>
        router.push(firstRunFormHref({ ...params, org: orgId ?? undefined, agent: agentId }) as never),
    }),
    [agentId, orgId],
  );
  if (me?.user.emailConfirmation === "required" && !me.user.workspaceCreationBlocked)
    return <ConfirmEmailScreen email={me.user.email} />;
  return (
    <SettingUpOrg orgId={orgId}>
      <ConnectHereContext.Provider value={here}>
        <SheetHostProvider>
          <FirstRunStep pushed={pushed} root={root} />
        </SheetHostProvider>
      </ConnectHereContext.Provider>
    </SettingUpOrg>
  );
}

/** The first run's connect form: its address, with the workspace being set up and the agent it connects for. */
const firstRunFormHref = (params: Record<string, string | undefined>) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  return `/onboarding/connect?${query.toString()}`;
};

/**
 * What connecting an app in the first run can't assume (a key, a server's question), pushed over its step: the
 * connectors' form, in the workspace being set up, the routine the app brings made for the first agent with its first
 * run left for the first delivery (`ConnectHere`). Done, it goes back to the step.
 */
export function FirstRunConnectForm({ params }: { params: ConnectFormParams & { org?: string; agent?: string } }) {
  const here = useMemo(
    () => ({ ...(params.agent ? { agentId: params.agent } : {}), firstRunLater: true }),
    [params.agent],
  );
  return (
    <SettingUpOrg orgId={params.org ?? null}>
      <ConnectHereContext.Provider value={here}>
        <SheetHostProvider>
          <ConnectFormScreen params={params} />
        </SheetHostProvider>
      </ConnectHereContext.Provider>
    </SettingUpOrg>
  );
}

/** What a first page or a step shows. */
type Shown = "purpose" | PushedStep;

function FirstRunStep({ pushed, root }: { pushed: PushedStep | undefined; root: boolean }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const gate = useOrgGate();
  const draft = useOnboardingDraft();
  // Only the step on screen opens the workspace or pushes the steps a visit left off at; one under it (or under an
  // invitation's screen) waits.
  const focused = useIsFocused();
  const first = pushed === undefined;
  // Asked again whenever the app comes back: a plan paid on the website meanwhile opens the workspace.
  const me = useQuery({ ...meQuery(api), refetchOnWindowFocus: "always" });
  const authConfig = useAuthConfig().data;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickingZone, setPickingZone] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  // The area whose agent is being made (its face works on the sky meanwhile).
  const [making, setMaking] = useState<FirstArea | null>(null);
  // What the steps share (`draft.ts`): a step pushed again finds the answers where the person left them.
  const created = draft?.created ?? null;
  const purpose = draft?.purpose ?? null;
  const name = draft?.name ?? "";
  const suggested = draft?.suggested ?? null;
  // The zone the person picked on the name's step, if they did.
  const pickedZone = draft?.zone ?? null;
  // The workspace the person is still in meanwhile (Add workspace).
  const another = draft?.another ?? null;
  const logo = draft?.logo ?? null;
  const custom = draft?.custom ?? false;
  const setName = (value: string) => updateOnboarding({ name: value });
  const orgName = name.trim();

  const unfinished = me.data?.organizations.find(settingUp);
  // Made here; else the one this person is setting up (a visit cut short, here or on the web), which resumes.
  const target =
    created ??
    (unfinished?.onboarding
      ? { orgId: unfinished.id, generalChannelId: unfinished.onboarding.generalChannelId }
      : null);
  const orgId = target?.orgId ?? null;
  const mine = me.data?.organizations.find((o) => o.id === orgId);
  // Asked again as the app comes back too: a step answered on the web meanwhile moves this one on.
  const settings = useQuery({
    queryKey: keys.settings(orgId ?? ""),
    queryFn: () => api.orgs.settings(orgId ?? ""),
    enabled: orgId !== null,
    refetchOnWindowFocus: "always",
  });
  const agents = useQuery({
    queryKey: keys.agents(orgId ?? ""),
    queryFn: () => api.agents.list(orgId ?? ""),
    enabled: orgId !== null,
    refetchOnWindowFocus: "always",
  });
  // The first delivery the server keeps for this person (ADR 0264): which agent the first run made, from which work.
  const delivery = useFirstDeliveryRow(orgId ?? "", orgId !== null);
  // The person's newest first-agent proposal: an agent made from it says its first task and lists its apps.
  const proposals = useFirstAgents(orgId ?? "");
  const lodi = agents.data?.find(isRightHand);
  // In the order they were made (the server's).
  const team = (agents.data ?? []).filter((a) => !isRightHand(a));
  const row = delivery.data ?? null;
  const firstAgent = (row ? team.find((a) => a.id === row.agentId) : undefined) ?? team[0];
  const area: FirstArea | "custom" | null =
    row && row.agentId === firstAgent?.id
      ? isFirstArea(row.area)
        ? row.area
        : row.area === CUSTOM_AREA
          ? "custom"
          : null
      : null;
  // Its first delivery armed (or gone): past the agent step for good, the work never offered again (ADR 0264 addendum).
  const armed = Boolean(row?.armedAt || row?.firedAt);
  // A first agent made a moment ago gives its place to the next one picked, so there is one first agent.
  const replaced = row && !row.firedAt ? row.agentId : null;
  const latest = proposals.data ?? null;
  const madeFrom = latest && firstAgent && latest.agentId === firstAgent.id ? latest : null;
  const option: FirstAgentOption | null =
    madeFrom && madeFrom.picked !== null ? (madeFrom.options[madeFrom.picked] ?? null) : null;
  // Made here as "For me", or one being set up that is.
  const personal = isPersonal(mine) || (created !== null && purpose === "personal");
  const { steps, at } = phoneRail({
    orgId,
    standing: mine?.standing,
    billingUrl: authConfig?.billingUrl,
    agent: firstAgent !== undefined,
    armed,
    passed: mine?.onboarding?.step,
    personal,
  });
  // Read once is enough: a refetch that fails later keeps the step on screen with what it read.
  const known =
    orgId === null ||
    (settings.data !== undefined && agents.data !== undefined && mine !== undefined && !delivery.isPending);
  // What this page asks: a pushed step its own; the first page, what the workspace is for while it doesn't exist yet,
  // else the rail's first step (a visit picked up again). Decided once, so the page never turns into another.
  const [decided, setDecided] = useState<Shown | null>(null);
  const firstShown: Shown | null =
    decided ?? (me.data && known ? (orgId === null ? "purpose" : (steps[0] ?? "area")) : null);
  if (first && decided === null && firstShown !== null) setDecided(firstShown);
  const shown: Shown | null = pushed ?? firstShown;
  const asking = shown === "purpose";
  const step: PhoneStep = shown === null || shown === "purpose" ? (steps[0] ?? "name") : shown;
  // Back on the name's step, the workspace's own zone (saved on another visit, maybe on the web), never the phone's.
  const zone = pickedZone ?? settings.data?.timezone ?? phoneTimezone();
  // The right hand works while anything saves, the steps' own requests included.
  const mutating = useIsMutating();
  const working = pending || mutating > 0;
  const start = useStartFirstAgent(orgId ?? "");
  const pick = usePickFirstAgent(orgId ?? "");

  // The address this sign-up was emailed a link to confirm (features/auth/confirmation.ts): the step says where it
  // went, until `me` says it's confirmed.
  const email = me.data?.user.email ?? "";
  // You, in the first question's drawings: the account's photo (Google's), else the initial of your name.
  const youName = me.data?.user.name || email;
  const photo = usePersonPhoto(me.data?.user.image);
  // A work address names its company: the name's field starts with it, selected, so typing replaces it.
  useEffect(() => {
    if (!draft || another || orgId || name !== "" || suggested !== null || !email) return;
    const guess = orgNameFromEmail(email);
    updateOnboarding({ suggested: guess ?? "", ...(guess ? { name: guess } : {}) });
  }, [draft, another, orgId, name, suggested, email]);
  // A workspace being set up shows its own name on its name's step, to keep or to change.
  const named = useRef(false);
  useEffect(() => {
    if (named.current || asking || step !== "name" || !mine) return;
    named.current = true;
    if (name === "") setName(mine.name);
  });
  const unconfirmed =
    email !== "" && confirmationSentTo() === email.toLowerCase() && me.data?.user.emailVerified !== true;

  const run = async (work: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(stepFailedText(t, e, i18n.language));
    } finally {
      setPending(false);
    }
  };

  /** The furthest step the server keeps, in `me` at once: the rail reads it from there. */
  const remember = (id: string, saved: { step: OnboardingStepId } | null) => {
    const now = qc.getQueryData<Me>(keys.me);
    if (!saved || !now) return;
    const organizations = now.organizations.map((o) =>
      o.id === id && o.onboarding ? { ...o, onboarding: { ...o.onboarding, step: saved.step } } : o,
    );
    qc.setQueryData<Me>(keys.me, { ...now, organizations });
  };

  /**
   * Finishes it and opens it where the app starts, the first run's screens leaving with it: #general, the right hand's
   * DM when the plan was left for the website, or the workspace's import.
   */
  const finish = async (how: "done" | "skipped" | "import") => {
    if (!target || onboardingNow()?.finishing) return;
    // From here the workspace takes the screens down: none of them is a way back to where the first run was opened.
    updateOnboarding({ finishing: true });
    try {
      const { orgId: id, generalChannelId } = target;
      const done = await finishOnboarding(api, id);
      analytics.track("onboarding_finished", { how });
      const landing = how === "import" ? null : landingOf(how, personal);
      const dm =
        landing === "rightHand" && done.agentId
          ? await api.dms.open(id, { agentId: done.agentId }).catch(() => null)
          : null;
      forgetConfirmationSent();
      // The answer that finished it says who the person is now: nothing is asked again.
      if (done.me) qc.setQueryData(keys.me, done.me);
      else await qc.invalidateQueries({ queryKey: keys.me });
      // The app's welcome then runs in it (ADR 0264's addendum): the photo stands the first agent beside the person.
      if (me.data) {
        markArrival(me.data.user.id, id, {
          from: "created",
          ...(firstAgent ? { agentId: firstAgent.id } : {}),
          ...(area && area !== "custom" ? { area } : {}),
        });
      }
      gate.choose(id);
      // The conversation finds its DM in the lists for its header, from the open's own answer. An older self-hosted
      // server doesn't send it: the list is read again, without waiting for it.
      if (dm?.dm) addDm(qc, id, dm.dm);
      else if (dm) void qc.invalidateQueries({ queryKey: keys.dms(id) });
      // The whole first run leaves at once, down to where the app starts, and the workspace opens over it.
      router.dismissTo("/");
      if (how === "import") router.push("/new-agent/import");
      else router.push(chatHref(dm?.channelId ?? generalChannelId));
    } catch (e) {
      updateOnboarding({ finishing: false });
      throw e;
    }
  };
  const open = (how: "done" | "skipped" | "import") => run(() => finish(how));

  /** The step after `from`, pushed over it (the system's back comes back to it). */
  const advance = (from: PhoneStep) => {
    const next = nextStep(steps, from);
    if (next) router.push(stepHref(next));
  };

  /** The logo picked on the name's step, sent once the workspace exists; a failure says so and leaves it out. */
  const sendLogo = async (id: string) => {
    if (!logo || logo.sent) return true;
    try {
      await api.orgs.setLogo(id, { imageBase64: logo.imageBase64, contentType: logo.contentType });
      updateOnboarding({ logo: { ...logo, sent: true } });
      void qc.invalidateQueries({ queryKey: keys.org(id) });
      return true;
    } catch {
      updateOnboarding({ logo: null });
      setLogoFailed(true);
      return false;
    }
  };

  /** Makes the workspace (or renames it, back on its name's step later), then `then`. */
  const save = (then?: () => void) =>
    run(async () => {
      let id = orgId;
      if (!id) {
        // "For me" asks no name: the word for it in the person's language; a company or team, the name typed.
        // Its zone, the owner's own too, in the same call.
        const res = await api.orgs.create({
          ...workspaceAnswer(t, purpose ?? "team", orgName),
          ...(zone ? { timezone: zone, memberTimezone: zone } : {}),
        });
        id = res.organization.id;
        const made = id;
        // The next step's data first, then the workspace among mine: it shows at once, with no wait between.
        await Promise.all([
          qc.prefetchQuery({ queryKey: keys.settings(made), queryFn: () => api.orgs.settings(made) }),
          qc.prefetchQuery({ queryKey: keys.agents(made), queryFn: () => api.agents.list(made) }),
          qc.prefetchQuery({ queryKey: keys.firstDelivery(made), queryFn: () => api.firstAgents.delivery(made) }),
        ]);
        if (res.me) qc.setQueryData(keys.me, res.me);
        else await qc.invalidateQueries({ queryKey: keys.me });
        updateOnboarding({ created: { orgId: made, generalChannelId: res.generalChannelId } });
      } else if (!personal) {
        await api.orgs.updateSettings(id, { name: orgName, ...(pickedZone ? { timezone: pickedZone } : {}) });
        await qc.invalidateQueries({ queryKey: keys.me });
      }
      // A logo that didn't go keeps the person on the step, the note saying so; Continue then goes on without it.
      if (await sendLogo(id)) then?.();
    });

  // Everything answered and no plan to wait for (a server of one's own, or paid on the website meanwhile): it opens.
  useEffect(() => {
    if (!focused || !known || at !== "open" || !draft || draft.autoOpened || draft.finishing) return;
    updateOnboarding({ autoOpened: true });
    void open("done");
  });

  // A visit picked up at a later step: the steps before it go under it, in place, so the system's back walks them as
  // it does on a first visit.
  useEffect(() => {
    if (!first || firstShown === null || firstShown === "purpose" || !focused || !draft || draft.resumed) return;
    updateOnboarding({ resumed: true });
    for (const later of stepsBetween(steps, firstShown, at)) router.push(stillHref(stepHref(later)));
  });

  /** The first agent kept elsewhere meanwhile (another device won, 409 `first_agents.kept`): read again, move on. */
  const keptElsewhere = async (e: unknown) => {
    if (!orgId || errorCode(e) !== "first_agents.kept") return false;
    const [kept] = await Promise.all([
      qc.fetchQuery({
        queryKey: keys.firstDelivery(orgId),
        queryFn: () => api.firstAgents.delivery(orgId),
        staleTime: 0,
      }),
      qc.invalidateQueries({ queryKey: keys.agents(orgId) }),
    ]);
    return kept !== null;
  };
  /** The first agent made (or kept elsewhere): its data read again, then its step. */
  const madeFirstAgent = async () => {
    if (!orgId) return;
    await Promise.all([
      qc.invalidateQueries({ queryKey: keys.firstDelivery(orgId) }),
      qc.invalidateQueries({ queryKey: keys.agents(orgId) }),
    ]);
    updateOnboarding({ custom: false });
    advance("area");
  };
  const firstAgentRun = (work: () => Promise<void>) =>
    run(async () => {
      try {
        await work();
      } catch (e) {
        if (await keptElsewhere(e)) return madeFirstAgent();
        throw e;
      }
    });

  const workspace = (mine?.name ?? orgName).trim();
  /** An area's agent: made (replacing the one made a moment ago from another work), with its routine, then met. */
  const startArea = (a: FirstArea) => {
    if (!orgId || pending) return;
    // The same work again (back from its agent), or the agent kept already: the agent made stays.
    if (armed || (row?.area === a && firstAgent?.id === row.agentId)) {
      updateOnboarding({ custom: false });
      return advance("area");
    }
    analytics.track("onboarding_area_picked", { area: a });
    setMaking(a);
    void firstAgentRun(async () => {
      try {
        const made = await start.mutateAsync({ ...areaAgentInput(t, a, workspace), replace: replaced });
        analytics.track("onboarding_agent_created", { from: "area", area: a });
        // Work that starts with no app starts with its routine; its first run is the first delivery.
        const routine = openAreaRoutine(t, a, {
          agentId: made.agentId,
          timezone: zone ?? "UTC",
          today: toYmd(new Date()),
        });
        if (routine) await api.routines.create(orgId, routine).catch(() => undefined);
        await madeFirstAgent();
      } finally {
        setMaking(null);
      }
    });
  };
  /** "Other": its agent's step asks its name and what it does, and makes it there. */
  const startCustom = () => {
    if (pending) return;
    analytics.track("onboarding_area_picked", { area: "custom" });
    if (armed) return advance("area");
    updateOnboarding({ custom: true });
    router.push(stepHref("agent"));
  };
  const ask = useAskSheet({
    orgId: orgId ?? "",
    variant: personal ? "personal" : "team",
    org: workspace,
    onProposal: (p, client) => {
      if (!orgId) return;
      void firstAgentRun(async () => {
        await pick.mutateAsync({ proposalId: p.id, index: 0, replace: replaced });
        analytics.track("onboarding_agent_created", { from: "ai", ai: client.id });
        await madeFirstAgent();
      });
    },
    onApp: (card) => {
      analytics.track("onboarding_area_picked", { area: "import", ...(card ? { app: card } : {}) });
      void open("import");
    },
  });

  const lodiLook = { ...agentLook(lodi ?? RIGHT_HAND_DEFAULT), id: lodi?.id ?? "right-hand" };
  // Nothing destroys on screen: until a workspace is set up these are the only screens, so the way out of the account
  // is one quiet "Sign out", which offers Sign out and, in red, Delete account in the system's list (a person must always reach
  // deleting their account, App Store 5.1.1(v); the web's first run takes it from there).
  const leave = () =>
    chooseAction(
      email,
      [
        { icon: "out", label: t("mobile.org.signOut"), onPress: () => void signOut() },
        {
          icon: "trash",
          label: t("deleteAccount.menu"),
          destructive: true,
          onPress: () => openWebPath("/onboarding?account=delete"),
        },
      ],
      t("mobile.common.cancel"),
    );
  const leaveAccount = <AuthLink label={t("mobile.org.signOut")} onPress={leave} />;
  // The app's start: "Sign out" on the bar's left, where the back would be (set once: it reads the e-mail as it's pressed).
  const leaving = useRef(leave);
  leaving.current = leave;
  const leaveAction = useMemo<HeaderAction[] | undefined>(
    () =>
      root
        ? [
            {
              icon: "out",
              sf: "rectangle.portrait.and.arrow.right",
              label: t("mobile.org.signOut"),
              text: true,
              onPress: () => leaving.current(),
            },
          ]
        : undefined,
    [root, t],
  );
  const bar = useHeaderActionOptions({ leftActions: leaveAction });
  const barOptions = useMemo(() => (root ? bar : null), [root, bar]);
  const barScreen = barOptions ? <Stack.Screen options={barOptions} /> : null;

  if (!orgId && me.data?.user.workspaceCreationBlocked === "owner_only") {
    return (
      <AuthScaffold
        sky="low"
        title={t("apps.consent.error.noWorkspace")}
        subtitle={t("onboarding.workspace.inviteOnly")}
        footer={leaveAccount}
      >
        {barScreen}
      </AuthScaffold>
    );
  }
  // Reading where a visit left off (or a visit that only has to open now): the steps' own sky with the right hand at
  // work on it and the question still being read, never a bare screen between the launch splash and the sky. A
  // failure to open says so here, with the way to try again and the way out.
  const loadFailed = settings.error ?? agents.error;
  if (!me.data || !known || shown === null || (at === "open" && (error || first))) {
    const failed = error ?? (loadFailed ? stepFailedText(t, loadFailed, i18n.language) : null);
    return (
      <AuthScaffold
        sky="low"
        {...(failed ? { title: failed } : {})}
        agent={lodiLook}
        agentMode={failed ? "idle" : "run"}
        {...(failed && me.data ? { footer: leaveAccount } : {})}
      >
        {barScreen}
        {failed ? (
          <Button
            variant="secondary"
            wide
            label={t("mobile.common.retry")}
            onPress={() => {
              updateOnboarding({ autoOpened: false });
              setError(null);
              if (settings.isError) void settings.refetch();
              if (agents.isError) void agents.refetch();
            }}
          />
        ) : null}
      </AuthScaffold>
    );
  }

  // Back on the first question once the workspace exists, its answer stands: the tiles keep it, Continue goes on.
  const answered = orgId !== null;
  // Continue on the first question: "For me" makes the workspace now; a company or team names it first, a step on.
  const next = () => {
    if (!purpose || pending) return;
    if (purpose === "team" && !personal) return router.push(stepHref("name"));
    if (answered) return router.push(stepHref("area"));
    void save(() => router.push(stepHref("area")));
  };
  const submitName = () => {
    if (orgName && !pending) void save(() => advance("name"));
  };
  const pickLogo = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.5,
      base64: true,
    });
    const a = res.canceled ? null : res.assets[0];
    if (!a?.base64 || a.base64.length > PHOTO_MAX_BASE64) return;
    setLogoFailed(false);
    updateOnboarding({
      logo: {
        uri: a.uri,
        imageBase64: a.base64,
        contentType: photoContentType(a.mimeType, a.fileName, a.base64),
        sent: false,
      },
    });
  };

  // Where this step stands ("Passo 3 de 5"), what it is for first; the agent's and the plan's name it too. A step a
  // payment took off the rail meanwhile counts last.
  const progress = asking ? undefined : stepProgress(t, steps, step);
  const failedLine = error ? (
    <Text variant="small" tone="danger" accessibilityLiveRegion="polite" style={CENTER}>
      {error}
    </Text>
  ) : null;
  const confirmation = unconfirmed ? <ConfirmationNote email={email} /> : null;
  const agentMode = working ? "run" : "idle";
  // The first page also says usage data is on, with the way to turn it off (ADR 0274).
  const footer = first && !pending ? <UsageNote /> : null;

  return (
    // Each step is a screen of its own: the push is its motion, so the question doesn't fade in again over it.
    <LayoutAnimationConfig skipEntering>
      {asking ? (
        <PurposeScreen
          title={another ? t("mobile.onb.anotherPurpose") : t("onboarding.purpose.title")}
          subtitle={
            another
              ? t("mobile.onb.anotherLead", { org: another })
              : me.data.user.name
                ? t("mobile.onb.purposeLead", { first: firstName(me.data.user.name) })
                : t("onboarding.purpose.lead")
          }
          agent={lodiLook}
          agentMode={agentMode}
          purpose={purpose}
          onPick={(mode) => {
            updateOnboarding({ purpose: mode });
            setError(null);
          }}
          you={{ name: youName, photo }}
          answered={answered}
          pending={pending}
          onContinue={next}
          footer={footer}
        >
          {barScreen}
          {failedLine}
          {confirmation}
        </PurposeScreen>
      ) : step === "name" ? (
        <NameScreen
          progress={progress}
          title={another ? t("mobile.onb.anotherTitle") : t("onboarding.workspace.title")}
          subtitle={another ? t("mobile.onb.anotherLead", { org: another }) : t("mobile.onb.nameSeen")}
          agent={lodiLook}
          agentMode={agentMode}
          name={name}
          onName={(value) => {
            setName(value);
            setError(null);
          }}
          onSubmit={submitName}
          onContinue={submitName}
          placeholderSelected={Boolean(suggested)}
          logo={logo?.uri ?? null}
          onLogo={() => void pickLogo()}
          zone={zone ? zoneLabel(zone, i18n.language) : null}
          onZone={() => setPickingZone(true)}
          hint={
            logoFailed
              ? t("mobile.onb.logoFailed")
              : suggested && name === suggested
                ? t("mobile.onb.nameFrom", { domain: email.split("@")[1] ?? "" })
                : null
          }
          pending={pending}
          footer={footer}
        >
          {barScreen}
          {failedLine}
          {/* The zones come in the app's sheet, over the step: the app's zone screens are the workspace's, under
              the first run's screens until a workspace opens. */}
          <ZoneSheet
            open={pickingZone}
            onClose={() => setPickingZone(false)}
            title={t("mobile.onb.zoneTitle")}
            value={zone}
            onPick={(picked) => {
              updateOnboarding({ zone: picked });
              setPickingZone(false);
            }}
          />
          {confirmation}
        </NameScreen>
      ) : step === "area" || !orgId ? (
        <AreaScreen
          progress={progress}
          areas={areasFor(personal)}
          working={making}
          onAsk={ask}
          onArea={startArea}
          onOther={startCustom}
          busy={pending}
          askMarks={<AskMarks />}
          footer={footer}
        >
          {barScreen}
          {failedLine}
        </AreaScreen>
      ) : step === "agent" ? (
        <AgentStep
          orgId={orgId}
          org={workspace}
          // "Other" makes its agent on this step, unless the first agent is kept already.
          agent={custom && !armed ? null : (firstAgent ?? null)}
          area={area}
          option={option}
          task={row?.task ?? null}
          zone={zone ?? "UTC"}
          progress={progress}
          pending={pending}
          failedLine={failedLine}
          replaced={replaced}
          run={run}
          onCreated={async () => {
            await Promise.all([
              qc.invalidateQueries({ queryKey: keys.firstDelivery(orgId) }),
              qc.invalidateQueries({ queryKey: keys.agents(orgId) }),
            ]);
            updateOnboarding({ custom: false });
          }}
          keptElsewhere={keptElsewhere}
          onDone={async (agentId) => {
            try {
              await api.firstAgents.keepDelivery(orgId, agentId);
            } catch (e) {
              if (!(await keptElsewhere(e))) throw e;
            }
            void qc.invalidateQueries({ queryKey: keys.firstDelivery(orgId) });
            analytics.track("onboarding_agent_done");
            remember(orgId, await api.orgs.saveOnboarding(orgId, { step: "agents" }));
            if (steps.includes("plan")) router.push(stepHref("plan"));
            else await finish("done");
          }}
        />
      ) : firstAgent ? (
        <PlanStep
          orgId={orgId}
          org={workspace}
          agent={firstAgent}
          area={area}
          personal={personal}
          mayPay={paysHere(can(mine, "manage_billing"))}
          progress={progress}
          pending={pending}
          failedLine={failedLine}
          onEnter={() => {
            analytics.track("onboarding_plan_skipped");
            void open("skipped");
          }}
        />
      ) : null}
    </LayoutAnimationConfig>
  );
}

/** The agent met (or "Other"'s to make), as the steps draw it. */
const stepAgentOf = (a: Pick<Agent, "id" | "name" | "appearance">): StepAgent => ({
  id: a.id,
  name: a.name,
  look: agentLook(a),
});

/**
 * Meeting the first agent (ADR 0264's addendum): its portrait on its own sky, what it does, and the apps it works in,
 * each with Connect (straight to the app's sign-in, a key on a screen of the first run; Gmail's sign-in in one tap). "Other" (`agent` null) asks its name
 * and what it does first, and makes it on its first Connect or on Continue. Continue never waits for an app.
 */
function AgentStep({
  orgId,
  org,
  agent,
  area,
  option,
  task,
  zone,
  progress,
  pending,
  failedLine,
  replaced,
  run,
  onCreated,
  keptElsewhere,
  onDone,
}: {
  orgId: string;
  org: string;
  agent: Agent | null;
  area: FirstArea | "custom" | null;
  option: FirstAgentOption | null;
  /** What "Other" said it does (its first task). */
  task: string | null;
  zone: string;
  progress: string | undefined;
  pending: boolean;
  failedLine: ReactNode;
  replaced: string | null;
  run: (work: () => Promise<void>) => Promise<void>;
  onCreated: () => Promise<void>;
  keptElsewhere: (e: unknown) => Promise<boolean>;
  onDone: (agentId: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const connectNow = useConnectNow();
  const start = useStartFirstAgent(orgId);
  const connectMailbox = useConnectMailbox(orgId, zone);
  const [customName, setCustomName] = useState("");
  const [customDoes, setCustomDoes] = useState("");
  const [connecting, setConnecting] = useState<string | null>(null);
  const making = agent === null;
  const madeFor = area && area !== "custom" && agent ? area : null;
  const ids = madeFor ? FIRST_AREAS[madeFor].apps : (option?.apps ?? []).flatMap((a) => (a.key ? [a.key] : []));
  const { apps } = useAgentApps(orgId, making ? [] : ids);
  const { connectedOf, whenOf } = useAppsState(orgId, agent?.id ?? null);
  const shown: StepAgent = agent
    ? stepAgentOf(agent)
    : { id: "new-agent", name: customName.trim() || "?", look: agentLook({ appearance: CUSTOM_LOOK }) };
  const words = agentWords(t, {
    area: madeFor,
    name: shown.name,
    org,
    making,
    does: option?.tasks[0] || agent?.role || task || null,
  });
  const ready = !making || (customName.trim() !== "" && customDoes.trim() !== "");

  /** The agent a Connect brings its routine to: "Other" makes it first. */
  const ensureAgent = async (): Promise<string | null> => {
    if (agent) return agent.id;
    if (!ready) return null;
    try {
      const made = await start.mutateAsync({
        area: CUSTOM_AREA,
        name: customName.trim(),
        // What it does is a sentence, not a role: it goes in its instructions and its first task.
        instructions: customDoes.trim(),
        appearance: CUSTOM_LOOK,
        task: customDoes.trim().slice(0, 500),
        replace: replaced,
      });
      analytics.track("onboarding_agent_created", { from: "custom" });
      await onCreated();
      return made.agentId;
    } catch (e) {
      if (await keptElsewhere(e)) {
        await onCreated();
        return null;
      }
      throw e;
    }
  };
  const connect = (app: AgentApp) =>
    run(async () => {
      const agentId = await ensureAgent();
      if (!agentId) return;
      analytics.track("onboarding_app_connect", { app: app.mailbox ? "gmail" : app.id });
      if (!app.mailbox) {
        if (app.catalog) await connectNow.run({ def: app.catalog });
        return;
      }
      setConnecting(app.id);
      try {
        if (await connectMailbox(agentId)) successHaptic();
      } finally {
        setConnecting(null);
      }
    });
  const rows = apps.map((app) => {
    const on = connectedOf(app);
    return { id: app.id, label: app.label, def: app.def, connected: on ? { ...on, when: whenOf(app) } : null };
  });
  return (
    <AgentScreen
      progress={progress}
      agent={shown}
      mode={pending || connecting ? "run" : "idle"}
      title={words.title}
      lead={words.lead}
      making={making}
      ready={ready}
      pending={pending}
      onContinue={() =>
        void run(async () => {
          const agentId = await ensureAgent();
          if (agentId) await onDone(agentId);
        })
      }
      label={words.label}
      apps={rows}
      onConnect={(row) => {
        const app = apps.find((a) => a.id === row.id);
        if (app) void connect(app);
      }}
      connecting={connecting}
      custom={making ? { name: customName, does: customDoes, onName: setCustomName, onDoes: setCustomDoes } : null}
    >
      {failedLine}
    </AgentScreen>
  );
}

/** The plan step with its reads: which of the agent's apps are connected. */
function PlanStep({
  orgId,
  org,
  agent,
  area,
  personal,
  mayPay,
  progress,
  pending,
  failedLine,
  onEnter,
}: {
  orgId: string;
  org: string;
  agent: Agent;
  area: FirstArea | "custom" | null;
  personal: boolean;
  mayPay: boolean;
  progress: string | undefined;
  pending: boolean;
  failedLine: ReactNode;
  onEnter: () => void;
}) {
  const { t, i18n } = useTranslation();
  const madeFor = area && area !== "custom" ? area : null;
  const { apps } = useAgentApps(orgId, madeFor ? FIRST_AREAS[madeFor].apps : []);
  const { connectedOf } = useAppsState(orgId, agent.id);
  const on = apps.filter((a) => connectedOf(a) !== null).map((a) => a.label);
  return (
    <PlanScreen
      progress={progress}
      agent={stepAgentOf(agent)}
      places={nextAreas(personal, madeFor).slice(0, PLAN_PLACES)}
      words={planWords(t, { area: madeFor, name: agent.name, org, personal, mayPay })}
      appsLine={appsLine(t, i18n.language, on)}
      pending={pending}
      onEnter={onEnter}
    >
      {failedLine}
    </PlanScreen>
  );
}

/** The places on the plan's night band beside the sleeping agent. */
const PLAN_PLACES = 4;

/**
 * The note that the sign-up's confirmation link went to the person's address, with a new link a tap away; gone once
 * `me` says the address is confirmed.
 */
function ConfirmationNote({ email }: { email: string }) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const [sent, setSent] = useState<"no" | "sending" | "sent" | "failed">("no");
  const resend = async () => {
    setSent("sending");
    setSent((await sendConfirmationLink(email)) ? "sent" : "failed");
  };
  return (
    <View style={styles.note} accessibilityLiveRegion="polite">
      <LineIcon name="mail" size={15} color={c.faint} variant="small" />
      <View style={styles.grow}>
        <Text variant="small" tone="muted">
          {sent === "sent" ? t("auth.newLinkSent", { email }) : t("onboarding.confirmation.sent", { email })}
        </Text>
        {sent === "sent" ? null : (
          <Pressable
            onPress={() => void resend()}
            disabled={sent === "sending"}
            accessibilityRole="button"
            // A 20-point line: 12 of slop around it reaches the 44-point target.
            hitSlop={12}
            style={({ pressed }) => [styles.linkButton, pressed ? styles.pressed : null]}
          >
            <Text variant="small" style={styles.bold}>
              {t("auth.sendNewLink")}
            </Text>
          </Pressable>
        )}
        {sent === "failed" ? (
          <Text variant="small" tone="danger">
            {t("mobile.app.failed")}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  note: { flexDirection: "row", alignItems: "flex-start", gap: 8, paddingTop: 8 },
  linkButton: { alignSelf: "flex-start", marginTop: 4 },
  pressed: { opacity: 0.6 },
});
