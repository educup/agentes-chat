import {
  type AgentProposal,
  ApiError,
  useAgentProposal,
  useAiAccounts,
  useAiHub,
  useApi,
  useBrainMachines,
  useCatalog,
  useChannels,
  useConnections,
  useCreateAgent,
  useCredentials,
  useCustomServers,
  useDenyAgentProposal,
  useDms,
  useModels,
  useNewAgentSetup,
  usePersonalAgentsServed,
  usePlatformKey,
  useSkills,
} from "@agenteschat/client";
import { type Level, saveLevels } from "@agenteschat/client/lib/access-levels";
import { draftLevels, draftMailLevels, proposedAudience, suggestedAiText } from "@agenteschat/client/lib/action-cards";
import { newAgentStart, newAgentStartText } from "@agenteschat/client/lib/agent-setup";
import { aiChoiceRows } from "@agenteschat/client/lib/ai-choice";
import {
  brainPickOptions,
  newPlanAccountOption,
  planAccountOption,
  planAccountOptionOf,
} from "@agenteschat/client/lib/brain-picker";
import { type ConnectedItem, connectedItems, itemName } from "@agenteschat/client/lib/connected";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { defaultPolicy, toMailLevel } from "@agenteschat/client/lib/mail";
import {
  type CardLevel,
  cardLevelFor,
  NAMED_CREATE,
  PERSONAL_STARTERS,
  presetChannels,
  ROLE_DEFAULTS,
  ROLE_GROUPS,
  savePart,
  starterApps,
  takenHandles,
} from "@agenteschat/client/lib/new-agent";
import { addsAgentsTo, can } from "@agenteschat/client/lib/permissions";
import { modelChoices, usableModels } from "@agenteschat/client/lib/providers";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { useNavigation } from "expo-router";
import { HeaderHeightContext } from "expo-router/react-navigation";
import { Fragment, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, StyleSheet, TextInput, type TextInputInstance, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated, {
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { useOrg } from "@/providers/org";
import {
  AgentAvatar,
  Button,
  Chip,
  EmptyState,
  fieldText,
  GROUPED_ROW,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Locked,
  PressScale,
  SCREEN_X,
  Sky,
  Text,
  useReducedMotion,
  useToast,
  weights,
} from "@/ui";
import { CoverBarBackdrop, CoverParallax, useCoverScroll, useScrollFade } from "@/ui/cover";
import { router } from "@/ui/navigation";
import { useReadableSide } from "@/ui/pane";
import { AiChoiceFields } from "../ai/AiChoice";
import { choiceText } from "../ai/hub";
import { chosenAi, newAgentAi, newAgentChoice, pickedAi } from "../ai/logic";
import { openConnectAi } from "../ai/NoAiCard";
import { usePlanHold } from "../ai/parts";
import { ConnectorIcon } from "../connectors/ConnectorIcon";
import { pickLevel } from "../connectors/pick-level";
import { suggestAgentName } from "../new/logic";
import { useOpenDm } from "../new/useOpenDm";
import { RowBones } from "../roles/parts";
import { useFailed } from "../routines/hooks";
import { proposedRoutineWhen } from "../routines/rule";
import { SettingsPage, useUnsavedGuard } from "../settings/parts";
import { useColors, useDirectory, useMeId, useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { BottomBar, FocusLive, goBack, PushedHeader, successHaptic, Tile, tapHaptic } from "../shared/parts";
import { TextArea } from "../shared/TextArea";
import { markArrived } from "./arrival";
import { type FullLook, fullLook } from "./edit";
import { ImportPicker, ImportPreview } from "./ImportAgents";
import { arrivedAgents, IMPORT_PREVIEW_HREF, landingOf, reportCounts } from "./import";
import { LookList } from "./LookPicker";
import {
  cardHandle,
  cardReady,
  flowDepth,
  INSTRUCTIONS_LIMIT,
  NEW_AGENT_CARD_HREF,
  NEW_PERSONAL_AGENT_HREF,
  type NewAgentPick,
  nameIdeas,
  roleOf,
  starterOf,
  startListParts,
} from "./new-agent";
import {
  draftDirty,
  editNewAgent,
  endNewAgent,
  finishNewAgent,
  holdNewAgentRelease,
  type NewAgentDraft,
  newAgentNow,
  pickNewAgent,
  pickWords,
  startNewAgent,
  useNewAgent,
} from "./new-agent-flow";
import { agentImportNow, closeAgentImport, openAgentImport, resetAgentImport, useAgentImport } from "./useAgentImport";

const NEW_AGENT = { kind: "newAgent" } as const;
/** "Conectar uma IA" at the end of Quem pensa's accounts. */
const CONNECT = "connect";
/** The server keeps at most this many apps in a new agent's setup (`SETUP_APPS_MAX`, ADR 0164). */
const SETUP_APPS_MAX = 12;
/** The longest name and bubble sentence the card takes (the web card's). */
const NAME_MAX = 40;
const WHAT_MAX = 500;

/**
 * "Criar agente" on the phone, the web's one card (ADR 0164) on two screens of the stack: where it starts (the list:
 * from scratch, then a personal workspace's starters or a team's ready-made roles) and its card, pushed over it (the
 * system's back, bar and edge swipe go back to the list). The card is the agent standing in its sky and saying who it
 * is in a bubble: its name (its @ comes from it), what it does in its own voice, then its look, the apps it uses at
 * their levels, how it works, who thinks and where it works. Budget and who it answers start at the workspace's
 * defaults and change on its page. Created, it opens the direct conversation with it, where its setup checklist
 * takes the rest (ADR 0155 §2). Bringing agents from another app lives in Configurações › Importar e exportar.
 *
 * This is the flow's first screen (`/new-agent`): the list, or the card when its address starts it. `initialWhat` (an
 * example in the empty Conversas) opens a card from scratch with that sentence. `proposalId` (an agent's proposal card,
 * ADR 0081) opens the card filled in with the draft, while the proposal is open.
 */
export function NewAgentScreen({
  initialWhat = "",
  proposalId = null,
  channelId = null,
  accountId = null,
}: {
  initialWhat?: string;
  proposalId?: string | null;
  /** A channel's "Criar agente" (its Adicionar sheet): the agent starts in that channel. */
  channelId?: string | null;
  /** A plan account of mine just connected (Connect AI's "Criar um agente com este plano"): it thinks with that one. */
  accountId?: string | null;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const proposal = useAgentProposal(orgId, proposalId);
  // The draft as it was when it opened: once created here the proposal is closed, and the form stays on.
  const opened = useRef<AgentProposal | null>(null);
  if (proposal.data?.canDecide && opened.current?.messageId !== proposal.data.messageId) opened.current = proposal.data;
  if (proposalId && !opened.current) {
    // Nothing to go on with: the bar's back leaves.
    return (
      <SettingsPage title={t("newAgent.title")}>
        {proposal.isPending ? (
          // The draft's own shape while it loads: rows, never a blank page.
          <GroupedList>
            <RowBones />
            <RowBones name={56} />
            <RowBones name={34} />
          </GroupedList>
        ) : (
          <EmptyState
            size="page"
            icon="agent"
            title={
              proposal.error instanceof ApiError && proposal.error.status === 403
                ? t("newAgent.proposalNoAccess")
                : t("newAgent.proposalClosed")
            }
          />
        )}
      </SettingsPage>
    );
  }
  return <FlowStart what={initialWhat} from={opened.current} channelId={channelId} accountId={accountId} />;
}

/**
 * Starts the flow's draft and shows where it starts: the list, or the card for an example or a proposal. It is the
 * flow's bottom screen, so leaving the flow with something typed asks here (the card's own back to the list never
 * does); the flow ends when this screen goes away.
 */
function FlowStart({
  what,
  from,
  channelId,
  accountId,
}: {
  what: string;
  from: AgentProposal | null;
  channelId: string | null;
  accountId: string | null;
}) {
  const { org } = useOrg();
  const meId = useMeId();
  const dir = useDirectory();
  const [first] = useState(() => {
    const proposed = from?.params.draft;
    return startNewAgent({
      what,
      suggested: suggestAgentName([...dir.agentById.values()].map((a) => a.name)),
      from,
      channelId,
      accountId,
      levels: proposed && can(org, "manage_agents") ? draftLevels(proposed) : {},
      mail: proposed && meId ? draftMailLevels(proposed, meId) : {},
    });
  });
  const d = useDraft() ?? first;
  const leave = useUnsavedGuard(draftDirty(d));
  // The screen that finishes (Criar, an import, a refusal) lets the leaving through this screen's guard.
  useEffect(() => holdNewAgentRelease(first.id, leave), [first.id, leave]);
  useEffect(() => () => endNewAgent(first.id), [first.id]);
  return from || what ? <Card d={d} /> : <StartList />;
}

/** The card pushed over the list (`/new-agent/card`). */
export function NewAgentCardScreen() {
  const d = useDraft();
  // Opened with no flow under it (its address on its own, after a restart): nothing to show, back where it came from.
  useEffect(() => {
    if (!newAgentNow()) goBack();
  }, []);
  return d ? <Card d={d} /> : null;
}

/** The flow's draft as this screen last saw it: a screen sliding away once the flow ended keeps what it showed. */
function useDraft(): NewAgentDraft | null {
  const live = useNewAgent();
  const last = useRef(live);
  if (live) last.current = live;
  return last.current;
}

/** A change made on the card: leaving the flow now asks first. */
function changeCard(change: Partial<NewAgentDraft> | ((now: NewAgentDraft) => Partial<NewAgentDraft>)) {
  editNewAgent((now) => ({ ...(typeof change === "function" ? change(now) : change), touched: true }));
}

/** Leaves every screen of the flow at once (its card, its first screen, an import's), back where it was opened. */
function useLeaveFlow() {
  const navigation = useNavigation();
  return () => {
    const depth = flowDepth(navigation.getState()?.routes.map((r) => r.name) ?? []);
    if (depth > 0) router.dismiss(depth);
  };
}

/** Mine, and the ones a proposal names: only where I may put an agent (in it and posting, or managing it). */
function useMyChannels(from: AgentProposal | null) {
  const orgId = useOrgId();
  const { org } = useOrg();
  const meId = useMeId();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const proposed = from?.params.draft;
  return useMemo(() => {
    const dmIds = new Set((dms.data ?? []).map((dm) => dm.channelId));
    return (channels.data ?? []).filter(
      (ch) => (ch.isMember || proposed?.channelIds.includes(ch.id)) && !dmIds.has(ch.id) && addsAgentsTo(ch, meId, org),
    );
  }, [channels.data, dms.data, proposed, meId, org]);
}

/**
 * A screen of the flow on the grouped gray, under the native bar ("Criar agente", the system's back), with its one
 * action pinned under its scroll, riding the keyboard (Android's snackbar keeps over it there too).
 */
function ListPage({ bar, children }: { bar?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const c = useColors();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <PushedHeader title={t("newAgent.title")} solid={false} grouped />
      <KeyboardAvoidingView behavior="padding" automaticOffset={Platform.OS === "android"} style={styles.fill}>
        <Animated.ScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.body, bar ? null : { paddingBottom: 32 + insets.bottom }]}
        >
          {children}
        </Animated.ScrollView>
        {bar ? (
          <BottomBar bottom={insets.bottom} ridesKeyboard>
            {bar}
          </BottomBar>
        ) : null}
      </KeyboardAvoidingView>
    </View>
  );
}

/** A screen's question and one line under it. */
function PageHead({ title, lead }: { title: string; lead?: string }) {
  return (
    <View style={styles.head}>
      <Text variant="title2" accessibilityRole="header">
        {title}
      </Text>
      {lead ? (
        <Text variant="small" tone="muted">
          {lead}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Where it starts: from scratch, then a personal workspace's own starting points (ADR 0159 §3) or a team's ready-made
 * roles, grouped. A row opens its card, filled in by it.
 */
function StartList() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const personal = isPersonal(org);
  // "Para mim" (ADR 0283 §12): a team's member makes their own personal agent, on a server that has them; the team's
  // agents ("Para o workspace") follow for who holds `create_agents`.
  const parts = startListParts({
    personalWorkspace: personal,
    served: usePersonalAgentsServed(),
    createsAgents: can(org, "create_agents"),
  });
  // A second tap while the card slides in would push another one.
  const opening = useRef(0);
  const open = (pick: NewAgentPick) => {
    const now = Date.now();
    if (now - opening.current < 600) return;
    opening.current = now;
    tapHaptic();
    pickNewAgent(pick, pickWords(t, pick));
    router.push(NEW_AGENT_CARD_HREF);
  };
  return (
    <ListPage>
      <PageHead title={t("newAgent.steps.role.title")} lead={t("newAgent.steps.role.lead")} />
      {parts.forMe ? (
        <GroupedList>
          <GroupedRow
            leading={<Tile icon="lock" size={36} />}
            label={t("personalAgents.new.forMe")}
            sub={t("personalAgents.new.forMeHint")}
            subLines={2}
            chevron
            onPress={() => router.push(NEW_PERSONAL_AGENT_HREF)}
          />
        </GroupedList>
      ) : null}
      {parts.teamHeading ? <GroupedHeader>{t("personalAgents.new.forTeam")}</GroupedHeader> : null}
      {parts.team ? (
        <GroupedList>
          <GroupedRow
            leading={<Tile icon="plus" size={36} />}
            label={t("newAgentCard.zero")}
            sub={t("newAgentCard.zeroSub")}
            media
            chevron
            onPress={() => open("zero")}
          />
        </GroupedList>
      ) : null}
      {parts.starters ? (
        // One person's agents (ADR 0159 §3): the right hand's personal ones, not a company's roles.
        <>
          <GroupedHeader>{t("newAgent.roleGroups.personal")}</GroupedHeader>
          <GroupedList>
            {PERSONAL_STARTERS.map((s) => (
              <GroupedRow
                key={s.id}
                leading={<AgentAvatar agent={fullLook(s.look)} size={36} live={false} />}
                label={t(`teamTemplates.agents.${s.id}.role`)}
                sub={t(`teamTemplates.agents.${s.id}.line`)}
                subLines={2}
                media
                chevron
                onPress={() => open(s.id)}
              />
            ))}
          </GroupedList>
        </>
      ) : null}
      {(parts.roles ? ROLE_GROUPS : []).map((group) => (
        <Fragment key={group.id}>
          <GroupedHeader>{t(`newAgent.roleGroups.${group.id}`)}</GroupedHeader>
          <GroupedList>
            {group.roles.map((id) => (
              <GroupedRow
                key={id}
                leading={<AgentAvatar agent={fullLook(ROLE_DEFAULTS[id].look)} size={36} live={false} />}
                label={t(`newAgent.roles.${id}.name`)}
                sub={t(`newAgent.roles.${id}.desc`)}
                subLines={2}
                // The face beside the name, the description under both at the row's whole width: never a face
                // beside three lines, so the rows stay one height.
                media
                chevron
                onPress={() => open(id)}
              />
            ))}
          </GroupedList>
        </Fragment>
      ))}
    </ListPage>
  );
}

/** The card: what lives on it (the agent in its sky) holds still while another screen is over it. */
function Card({ d }: { d: NewAgentDraft }) {
  return (
    <FocusLive>
      <CardBody d={d} />
    </FocusLive>
  );
}

/**
 * Who thinks for the new agent (ADR 0094): the workspace's last setup where it can think for an agent of mine, a plan
 * account just connected, or what "Quem pensa" picks; a proposal says its own.
 */
function useNewAgentThinks(d: NewAgentDraft) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const { org } = useOrg();
  const meId = useMeId();
  const lastSetup = useNewAgentSetup(orgId, can(org, "create_agents"));
  const brainMachines = useBrainMachines(orgId);
  const models = useModels();
  const credentials = useCredentials(orgId, can(org, "manage_credentials"));
  const platform = usePlatformKey(orgId);
  const { aiPick, optionsBefore } = d;
  const proposed = d.from?.params.draft;
  const keys = credentials.data ?? [];
  const choices = modelChoices(models.data?.models ?? [], keys, platform.data ?? false);
  const usable = usableModels(choices);
  const start = proposed ? null : newAgentStart(lastSetup.data, { ownerIsMe: true, usable, keys });
  // Or anything else "Quem pensa" offers (the one AI choice), picked in place.
  const aiAccounts = useAiAccounts(orgId, !proposed);
  const held = usePlanHold(orgId, org) !== null;
  const brainOptions = brainPickOptions(t, i18n.language, {
    api: choices,
    machines: brainMachines.data ?? [],
    accounts: aiAccounts.data?.accounts ?? [],
    ownerIsMe: true,
    held,
  });
  // "Conectar uma IA" from the card (the same screens as Settings, for the agents I create): a plan account that
  // wasn't among the choices when it opened is what the agent thinks with, over a pick made before; nothing new keeps
  // the pick.
  const ownPlan = planAccountOption(brainOptions);
  const askedPlan = d.accountId ? planAccountOptionOf(brainOptions, d.accountId) : undefined;
  const connectedHere = optionsBefore ? newPlanAccountOption(brainOptions, optionsBefore) : undefined;
  // No last setup to start from: a plan account of mine that can think for it (one connected before I had an agent).
  const pick = connectedHere ? null : aiPick;
  const chosen = connectedHere ?? (pick ? null : (askedPlan ?? (proposed || start ? null : (ownPlan ?? null))));
  const thinks = pick
    ? chosenAi(pick, start?.autonomy)
    : chosen
      ? pickedAi(chosen.pick, aiAccounts.data?.computers)
      : newAgentAi(start);
  const choice = pick ?? newAgentChoice(chosen?.pick, chosen ? null : start, usable.size > 0);
  const { hub, loading: hubLoading } = useAiHub(orgId);
  const pickRow = pick
    ? aiChoiceRows(hub, { target: NEW_AGENT, viewerId: meId ?? "", current: pick }).find((r) => r.selected)
    : undefined;
  const startText = start
    ? newAgentStartText(t, i18n.language, start, {
        models: models.data?.models ?? [],
        machines: brainMachines.data ?? [],
        provider: lastSetup.data?.account?.provider,
      })
    : "";
  // What it thinks with unless another is picked, in words.
  const startsOn = chosen?.title ?? (start ? startText : t("brain.auto.label"));
  const thinksLabel = pickRow ? choiceText(t, pickRow, i18n.language).label : startsOn;
  const connect = () => {
    editNewAgent({ optionsBefore: new Set(brainOptions.map((o) => o.value)) });
    openConnectAi({ forNew: "1" });
  };
  return { held, thinks, choice, hub, hubLoading, startsOn, thinksLabel, connect };
}

function CardBody({ d }: { d: NewAgentDraft }) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const toast = useToast();
  const failed = useFailed();
  const api = useApi();
  const orgId = useOrgId();
  const { org } = useOrg();
  const insets = useSafeAreaInsets();
  const personal = isPersonal(org);
  // Giving a new agent apps is for who edits any agent: anyone else's starts without them (ADR 0085 §5).
  const managesAgents = can(org, "manage_agents");
  const meId = useMeId();
  const dir = useDirectory();
  const create = useCreateAgent(orgId);
  const openDm = useOpenDm();
  const catalog = useCatalog();
  const connections = useConnections(orgId);
  const servers = useCustomServers(orgId);
  const library = useSkills(orgId);
  const deny = useDenyAgentProposal(orgId);
  const myChannels = useMyChannels(d.from);
  const leaveFlow = useLeaveFlow();
  const { held, thinks, choice, hub, hubLoading, startsOn, thinksLabel, connect } = useNewAgentThinks(d);
  const [busy, setBusy] = useState(false);
  const { from, pick, name, what, look, instructions, mailLevels, withRoutine } = d;
  const proposed = from?.params.draft;
  const role = roleOf(pick);
  const starter = starterOf(pick);

  // The cover's sky lags behind the scroll and stretches on pull; the agent fades as it nears the bar, whose title is
  // its name once the bubble has gone under it (set when the scroll crosses that line, never per frame).
  const { y, onScroll } = useCoverScroll();
  const barBottom = useContext(HeaderHeightContext) || insets.top + PEEK_BAR;
  const underBar = FACE_TOP - barBottom;
  const [named, setNamed] = useState(false);
  useAnimatedReaction(
    () => y.get() > underBar + NAME_UNDER_BAR,
    (now, before) => {
      if (now !== before) scheduleOnRN(setNamed, now);
    },
    [underBar],
  );
  // On a large screen the card keeps to the readable column under its sky, which runs edge to edge (ADR 0212).
  const side = useReadableSide();
  const sides = side > 0 ? { paddingHorizontal: SCREEN_X + side } : null;

  // The face answers the name (a first-time moment): it looks down at the bubble while the name is typed and, when the
  // field is left, smiles.
  const [naming, setNaming] = useState(false);
  const [cheer, setCheer] = useState(false);
  const cheerTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(cheerTimer.current), []);
  const whatField = useRef<TextInputInstance | null>(null);
  const nameDone = () => {
    // Left once: the Next that moves on and the blur that follows it are one leaving.
    if (!naming) return;
    setNaming(false);
    if (!name.trim()) return;
    setCheer(true);
    clearTimeout(cheerTimer.current);
    cheerTimer.current = setTimeout(() => setCheer(false), 900);
  };

  // The person left this screen while it was made: it exists, as the toast says, and moving them now would pop or
  // cover wherever they went.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  const g = agentGrammar(name.trim());
  const roleName = proposed
    ? proposed.role
    : role
      ? t(`newAgent.roles.${role}.name`)
      : starter
        ? t(`teamTemplates.agents.${starter.id}.role`)
        : "";
  const taken = useMemo(
    () => takenHandles([...dir.agentById.values()], [...dir.memberById.values()]),
    [dir.agentById, dir.memberById],
  );
  const kept = proposed ? { name: proposed.name, handle: proposed.handle } : null;
  const { handle, isTaken } = cardHandle(name, taken, kept);
  const handleLine = !name.trim()
    ? roleName || t("newAgentCard.handleBlank")
    : isTaken
      ? t("newAgentCard.handleTaken", { ...g, handle })
      : roleName
        ? t("newAgentCard.handleRole", { handle, role: roleName })
        : t("newAgentCard.handle", { handle });
  // Name ideas while an agent from scratch has none, from what it will do; a tap tries one on.
  const takenNames = useMemo(
    () => new Set([...dir.agentById.values()].map((a) => a.name.trim().toLocaleLowerCase())),
    [dir.agentById],
  );
  const ideas = useMemo(
    () => (pick === "zero" && !name.trim() ? nameIdeas((key) => t(key), what, takenNames) : []),
    [pick, name, what, takenNames, t],
  );

  // The apps on the card: the ones chosen here, else its starting point's among what is connected (who doesn't manage
  // agents gives none). A proposal lists what it asked for at any level, so a change can be taken back.
  const items = useMemo(
    () => connectedItems(connections.data ?? [], servers.data ?? [], catalog.data?.connectors ?? []),
    [connections.data, servers.data, catalog.data],
  );
  const startApps = useMemo(() => {
    const out: Record<string, Level> = {};
    if (!managesAgents) return out;
    for (const i of items) {
      if (!i.def || i.custom) continue;
      const level = cardLevelFor(personal, role, i.def.id);
      if (level) out[i.id] = level;
    }
    return out;
  }, [items, managesAgents, personal, role]);
  const apps = d.apps ?? startApps;
  const onCard = items.filter((i) => i.id in apps && (proposed || apps[i.id] !== "none"));
  const others = items.filter((i) => !onCard.includes(i));
  const granted = onCard.filter((i) => (apps[i.id] ?? "none") !== "none");
  const myMail = (proposed?.mail ?? []).filter((m) => m.accountId in mailLevels);
  const setApp = (id: string, level: Level | null) =>
    changeCard((now) => {
      const rest: [string, Level][] = Object.entries(now.apps ?? startApps).filter(([key]) => key !== id);
      return { apps: Object.fromEntries(level === null ? rest : [...rest, [id, level] as [string, Level]]) };
    });
  const chooseLevel = (title: string, current: string, choose: (level: Level) => void) =>
    void pickLevel(t, title, current).then((level) => {
      if (level) choose(level);
    });
  const appName = (i: ConnectedItem) => itemName(t, i);
  const levelText = (level: Level) =>
    level === "none" ? t("access.level.none") : t(`newAgentCard.level.${level === "write" ? "write" : "read"}`);
  const addApp = async () => {
    const key = await pickOne({
      title: name.trim() ? t("newAgentCard.picker.title", g) : t("newAgentCard.picker.titleBlank"),
      search: others.length > 8,
      options: others.map((i) => ({
        key: i.id,
        label: appName(i),
        sub: i.account ?? undefined,
        leading: {
          kind: "node" as const,
          node: <ConnectorIcon def={i.def} image={i.image} label={appName(i)} size={28} />,
        },
      })),
    });
    const item = others.find((i) => i.id === key);
    if (item) setApp(item.id, (item.def && cardLevelFor(personal, role, item.def.id)) || "read");
  };

  // Where it works (a team's, or a proposal's): its role's channels among mine and the one it was asked from.
  const channelIds = useMemo(
    () => d.channelIds ?? new Set([...d.asked, ...(role ? presetChannels(role, myChannels) : [])]),
    [d.channelIds, d.asked, role, myChannels],
  );
  const showsChannels = !personal || Boolean(proposed);
  const toggleChannel = (id: string) =>
    changeCard(() => {
      const next = new Set(channelIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { channelIds: next };
    });

  const ready = cardReady({ pick, name, handle, what, instructions });
  const createName = name.trim();
  const createLabel =
    createName && createName.length <= NAMED_CREATE
      ? t("newAgentCard.create", { name: createName })
      : t("newAgentCard.createBlank");
  const howLabel = name.trim() ? t("newAgentCard.how", g) : t("newAgentCard.howBlank");

  const refuse = () => {
    if (!from) return;
    deny.mutate(from.messageId, {
      onSuccess: () => {
        finishNewAgent();
        if (!left.current) leaveFlow();
      },
      onError: failed,
    });
  };

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    try {
      // Its setup checklist (ADR 0155 §2, ADR 0164): the apps on the card, then the ones its starting point uses that
      // aren't connected yet, for its chat to suggest.
      const connectedDefs = new Set(items.flatMap((i) => (i.def ? [i.def.id] : [])));
      const suggested = proposed
        ? Object.fromEntries((proposed.later ?? []).map((id) => [id, "read" as const]))
        : starterApps({ role, starter: starter?.id ?? null });
      const later = Object.entries(suggested).filter(([id]) => !connectedDefs.has(id));
      const given = granted.flatMap((i): [string, CardLevel][] =>
        i.def ? [[i.def.id, apps[i.id] === "write" ? "write" : "read"]] : [],
      );
      const setupApps = Object.fromEntries([...later, ...given].slice(0, SETUP_APPS_MAX));
      const hello = what.trim();
      const agent = await create.mutateAsync({
        name: name.trim(),
        handle,
        role: roleName,
        instructions: instructions.trim() || hello,
        model: thinks.model,
        setup: {
          role,
          ...(starter ? { starter: starter.id } : {}),
          ...(hello ? { hello } : {}),
          apps: setupApps,
        },
        ownerUserId: meId ?? null,
        // Who its proposal said may talk to it, from its first moment; else a personal workspace's new agent answers
        // its owner only (ADR 0159 §3a): someone who joins later is not answered by every agent made while the person
        // was alone.
        audience: proposedAudience(from?.params.draft) ?? { mode: personal ? "owner" : "everyone", userIds: [] },
        credentialId: thinks.credentialId,
        monthlyBudgetUsd: null,
        appearance: look,
        ...(from ? { proposal: from.messageId } : {}),
        ...(thinks.autonomy ? { autonomy: thinks.autonomy } : {}),
      });
      // It exists: leaving the flow from here on asks nothing.
      finishNewAgent();
      // The rest of the card, as the web's: its channels, its apps' levels, the default skills. One part at a time,
      // so a refused one doesn't keep the rest (the AI below too) from saving.
      const failures: unknown[] = [];
      const joined = showsChannels ? myChannels.filter((ch) => channelIds.has(ch.id)) : [];
      if (joined.length > 0)
        await savePart(failures, () =>
          api.agents.setChannels(
            orgId,
            agent.id,
            joined.map((ch) => ({ channelId: ch.id })),
          ),
        );
      const grants = Object.fromEntries(granted.map((i) => [`connector:${i.id}`, apps[i.id] as Level]));
      if (Object.keys(grants).length > 0) await savePart(failures, () => saveLevels(api, orgId, agent.id, grants));
      const list = library.data ?? [];
      if (list.length > 0)
        await savePart(failures, () =>
          api.skills.setForAgent(
            orgId,
            agent.id,
            list.map((s) => ({ skillId: s.id, enabled: s.defaultForNewAgents })),
          ),
        );
      // The AI the server suggests for me: an account of mine on its computer; the workspace's model needs nothing.
      const ai = proposed?.ai;
      if (ai?.kind === "account") {
        await savePart(failures, async () => {
          await api.sandbox.setTarget(orgId, agent.id, ai.machineId);
          await api.agents.setBrain(orgId, agent.id, { brain: ai.brain, account: ai.accountId });
        });
      }
      // Or the last setup's plan, with its model, effort and the rest; on the API, its context window.
      const plan = thinks.plan;
      if (plan) {
        await savePart(failures, async () => {
          if (plan.machineId) await api.sandbox.setTarget(orgId, agent.id, plan.machineId);
          await api.agents.setBrain(orgId, agent.id, plan.input);
        });
      } else if (thinks.contextTokens !== null) {
        await savePart(failures, () =>
          api.agents.setBrain(orgId, agent.id, { brain: "model", contextTokens: thinks.contextTokens }),
        );
      }
      // My own mailboxes at the level chosen here (every send asks), then its routine, now that it is where it reports.
      for (const [accountId, level] of Object.entries(mailLevels)) {
        if (level === "none") continue;
        await savePart(failures, () =>
          api.mail.setAgent(orgId, agent.id, accountId, {
            level: toMailLevel(level),
            canDelete: false,
            policy: defaultPolicy(),
          }),
        );
      }
      if (from && proposed?.routine && withRoutine)
        await savePart(failures, () => api.agents.proposalRoutine(orgId, from.messageId));
      if (failures.length > 0) toast({ title: t("mobile.newAgent.partly"), icon: "x" });
      else {
        successHaptic();
        // Agentes greets it once when it is next on screen (its row comes in, the others look at it).
        markArrived(agent.id);
        // It joined (a personal workspace has no team to join: it is here, ADR 0159), and what it thinks with, under
        // its face: the one note before its conversation opens.
        toast({
          title: personal
            ? t("newAgent.createdTitlePersonal", { name: agent.name })
            : t("mobile.agents.created", { name: agent.name }),
          subtitle: t("mobile.agents.thinksWith", { label: thinksLabel }),
          agentId: agent.id,
          // Its profile one tap away while its conversation opens under the toast.
          action: { label: t("mobile.chat.profile"), onPress: () => router.push(`/agent/${agent.id}`) },
        });
      }
      if (left.current) return;
      if (from) {
        // From its card: the flow's screens go, back to that conversation as it was, Connect over it when it has
        // nothing to think with.
        leaveFlow();
        if (ai?.kind === "none" && !held) openConnectAi({ agentId: agent.id });
        return;
      }
      // It exists either way (Criar again would only find its @ taken): on to its conversation, every screen over the
      // tabs closed on the way. Only a plan the person chose to connect here opens over it; with nothing to think with
      // yet, the conversation's own line says so and connects from there (ADR 0061 §6), so nothing jumps in front of
      // its first message.
      void openDm({ agentId: agent.id }).then(() => {
        // On a billing hold nothing connects before the plan.
        if (held) return;
        if (thinks.connect) openConnectAi({ agentId: agent.id, plan: thinks.connect });
      });
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  };

  const field = { color: c.ink };
  return (
    <View style={[styles.fill, { backgroundColor: c.grouped }]}>
      <KeyboardAvoidingView behavior="padding" automaticOffset={Platform.OS === "android"} style={styles.fill}>
        <Animated.ScrollView
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.cardBody}
        >
          {/* The agent standing in its own sky, edge to edge behind the bar, as on its page: what the card changes. */}
          <View style={styles.cover}>
            <CoverParallax y={y} style={StyleSheet.absoluteFill}>
              <Sky color={look.color} depth={1} style={StyleSheet.absoluteFill} />
            </CoverParallax>
            <CardFace
              look={look}
              name={name.trim() || t("newAgent.previewName")}
              naming={naming}
              cheer={cheer}
              y={y}
              underBar={underBar}
            />
          </View>
          <Locked when={busy}>
            <View style={[styles.page, sides]}>
              {/* Its bubble: who it is in its own voice, the name and what it does typed in place. */}
              <GroupedList>
                <View style={styles.bubble}>
                  <Text variant="small" tone="muted">
                    {name.trim() ? t("newAgentCard.hi", g) : t("newAgentCard.hiBlank")}
                  </Text>
                  <TextInput
                    value={name}
                    onChangeText={(value) => changeCard({ name: value })}
                    maxLength={NAME_MAX}
                    autoCorrect={false}
                    placeholder={t("newAgentCard.namePlaceholder")}
                    placeholderTextColor={c.faint}
                    accessibilityLabel={t("newAgentCard.name")}
                    style={[styles.name, fieldText("title1", weights.bold), field]}
                    onFocus={() => setNaming(true)}
                    onBlur={nameDone}
                    returnKeyType="next"
                    submitBehavior="submit"
                    onSubmitEditing={() => {
                      nameDone();
                      whatField.current?.focus();
                    }}
                  />
                  {ideas.length > 0 ? (
                    <View style={styles.ideas}>
                      <Text variant="small" tone="muted">
                        {t("newAgentCard.namesLead")}
                      </Text>
                      {ideas.map((idea) => (
                        <PressScale
                          key={idea}
                          onPress={() => {
                            tapHaptic();
                            changeCard({ name: idea });
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={idea}
                          hitSlop={IDEA_SLOP}
                        >
                          <Chip label={idea} />
                        </PressScale>
                      ))}
                    </View>
                  ) : null}
                  <TextInput
                    ref={whatField}
                    value={what}
                    onChangeText={(value) => changeCard({ what: value })}
                    maxLength={WHAT_MAX}
                    multiline
                    scrollEnabled={false}
                    placeholder={t("newAgentCard.whatPlaceholder")}
                    placeholderTextColor={c.faint}
                    accessibilityLabel={t("newAgentCard.what")}
                    style={[styles.what, fieldText("body"), field]}
                  />
                  <Text variant="footnote" tone="faint" style={styles.handle}>
                    {handleLine}
                  </Text>
                </View>
              </GroupedList>

              <LookList look={look} onChange={(value: FullLook) => changeCard({ look: value })} />

              <GroupedHeader>{t("newAgentCard.uses")}</GroupedHeader>
              <GroupedList>
                {onCard.map((i) => {
                  const level = apps[i.id] ?? "none";
                  const app = appName(i);
                  return (
                    <GroupedRow
                      key={i.id}
                      leading={<ConnectorIcon def={i.def} image={i.image} label={app} size={32} />}
                      label={app}
                      {...(i.account ? { sub: i.account } : {})}
                      value={levelText(level)}
                      // Chosen in place (the app's picker): "Nenhum" takes it off the card.
                      menu={managesAgents}
                      {...(managesAgents
                        ? {
                            onPress: () =>
                              chooseLevel(app, level, (l) => setApp(i.id, l === "none" && !proposed ? null : l)),
                          }
                        : {})}
                    />
                  );
                })}
                {myMail.map((box) => (
                  <GroupedRow
                    key={box.accountId}
                    icon="mail"
                    label={box.address}
                    value={levelText(mailLevels[box.accountId] ?? "none")}
                    menu
                    onPress={() =>
                      chooseLevel(box.address, mailLevels[box.accountId] ?? "none", (l) =>
                        changeCard((now) => ({ mailLevels: { ...now.mailLevels, [box.accountId]: l } })),
                      )
                    }
                  />
                ))}
                {onCard.length + myMail.length === 0 ? (
                  <GroupedRow
                    label={t("newAgentCard.usesNone")}
                    faint
                    {...(managesAgents
                      ? {}
                      : {
                          hint: {
                            name: t("common.about", { label: t("newAgentCard.uses") }),
                            text: t("newAgent.accessAdmins"),
                          },
                        })}
                  />
                ) : null}
                {managesAgents && others.length > 0 ? (
                  <GroupedRow
                    icon="plus"
                    label={onCard.length > 0 ? t("newAgentCard.otherApp") : t("newAgentCard.chooseApps")}
                    accent
                    onPress={() => void addApp()}
                  />
                ) : null}
              </GroupedList>
              <GroupedFooter>{t("newAgentCard.app.asksAny")}</GroupedFooter>

              <GroupedHeader>{howLabel}</GroupedHeader>
              {/* The list draws the field's surface (radius 14, raised), like the fields around it. */}
              <GroupedList>
                <TextArea
                  value={instructions}
                  limit={INSTRUCTIONS_LIMIT}
                  onChangeText={(value) => changeCard({ instructions: value })}
                  placeholder={t("newAgentCard.instructionsPlaceholder")}
                  accessibilityLabel={t("newAgent.instructions")}
                  minHeight={120}
                  scrollEnabled={false}
                  style={styles.bare}
                />
              </GroupedList>

              {/* A proposal's AI reads "Thinks with …" itself: no header over it. */}
              {proposed ? (
                <>
                  <View style={styles.gap} />
                  <GroupedList>
                    <GroupedRow icon="brain" label={suggestedAiText(t, proposed.ai)} labelLines={2} />
                  </GroupedList>
                </>
              ) : (
                // On a billing hold nothing connects nor thinks before the plan: no choice to make, as on the web.
                !held && (
                  <>
                    <GroupedHeader>{t("mobile.intentAgents.thinks")}</GroupedHeader>
                    {choice && !hub && !hubLoading ? (
                      // An older server has no "Contas de IA" to choose from: what it starts on, said.
                      <GroupedList>
                        <GroupedRow icon="key" label={startsOn} labelLines={2} />
                        <GroupedRow icon="plus" label={t("aiAccounts.page.connect")} onPress={connect} />
                      </GroupedList>
                    ) : choice ? (
                      <AiChoiceFields
                        target={NEW_AGENT}
                        value={choice}
                        onChange={(next) => editNewAgent({ aiPick: next, optionsBefore: null })}
                        extras={[
                          {
                            option: {
                              key: CONNECT,
                              label: t("aiAccounts.page.connect"),
                              leading: { kind: "icon", name: "plus" },
                              section: " ",
                            },
                            onPick: connect,
                          },
                        ]}
                      />
                    ) : (
                      <GroupedList>
                        <GroupedRow icon="plus" label={t("aiAccounts.page.connect")} onPress={connect} />
                      </GroupedList>
                    )}
                    {/* On a key or the workspace's model: the plan is the other way, said once. */}
                    {!choice || choice.brain === "model" ? (
                      <GroupedFooter>
                        {t("mobile.newAgent.planHint", agentGrammar(name.trim() || t("newAgent.defaultName")))}
                      </GroupedFooter>
                    ) : null}
                  </>
                )
              )}

              {proposed?.routine ? (
                <>
                  <GroupedHeader>{t("newAgent.routine")}</GroupedHeader>
                  <GroupedList>
                    <GroupedRow
                      label={`${proposed.routine.name} · ${proposedRoutineWhen(t, i18n.language, proposed.routine)}`}
                      labelLines={2}
                      toggle={withRoutine}
                      onPress={() => changeCard((now) => ({ withRoutine: !now.withRoutine }))}
                    />
                  </GroupedList>
                  <GroupedFooter>{proposed.routine.prompt}</GroupedFooter>
                </>
              ) : null}

              {showsChannels ? (
                <>
                  <GroupedHeader>{t("newAgentCard.worksIn")}</GroupedHeader>
                  <GroupedList>
                    {myChannels.map((ch) => (
                      <GroupedRow
                        key={ch.id}
                        label={`#${ch.name}`}
                        toggle={channelIds.has(ch.id)}
                        onPress={() => toggleChannel(ch.id)}
                      />
                    ))}
                  </GroupedList>
                  <GroupedFooter>
                    {myChannels.length > 0 ? t("newAgent.channelsHelp") : t("newAgent.noChannels")}
                  </GroupedFooter>
                </>
              ) : null}

              {from ? (
                // Saying no to the proposal: the page's last row, apart, in red (never a button under the list).
                <>
                  <View style={styles.gap} />
                  <GroupedList>
                    <GroupedRow
                      icon="x"
                      label={t("approval.refuse")}
                      danger
                      disabled={busy || deny.isPending}
                      onPress={refuse}
                    />
                  </GroupedList>
                </>
              ) : null}
            </View>
          </Locked>
        </Animated.ScrollView>
        <BottomBar bottom={insets.bottom} ridesKeyboard>
          <Button
            variant="primary"
            wide
            label={createLabel}
            loading={busy}
            disabled={!ready}
            onPress={() => void submit()}
          />
        </BottomBar>
      </KeyboardAvoidingView>
      {/* What the clear bar becomes behind the name once the cover is under it (the system draws it on iOS 26). */}
      <CoverBarBackdrop y={y} from={underBar - 30} to={underBar + 70} height={barBottom} />
      <PushedHeader
        // The bar has no title while the cover shows: the name comes in once the bubble has gone under it.
        title={named ? name.trim() || t("newAgent.title") : ""}
        plate
        solid={false}
      />
    </View>
  );
}

/**
 * The agent on the cover, as on its page (96, unframed): it looks down at the bubble while its name is typed, smiles
 * and hops when the name is done (a first-time moment: transform only, on the UI thread), and fades as it nears the
 * bar.
 */
function CardFace({
  look,
  name,
  naming,
  cheer,
  y,
  underBar,
}: {
  look: FullLook;
  name: string;
  naming: boolean;
  cheer: boolean;
  y: SharedValue<number>;
  underBar: number;
}) {
  const reduced = useReducedMotion();
  const fade = useScrollFade(y, underBar - 30, underBar + 70);
  const hop = useSharedValue(0);
  const hopped = useAnimatedStyle(() => ({ transform: [{ translateY: hop.get() }] }));
  useEffect(() => {
    if (!cheer || reduced) return;
    const up = withSpring(-4, { duration: 220, dampingRatio: 0.6 });
    const down = withSpring(0, { duration: 300, dampingRatio: 0.8 });
    hop.set(withSequence(up, down));
  }, [cheer, reduced, hop]);
  return (
    <Animated.View style={fade} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Animated.View style={hopped}>
        <AgentAvatar
          agent={look}
          size={FACE}
          name={name}
          framed={false}
          {...(naming ? { gaze: "down" as const } : {})}
          {...(cheer ? { expression: "happy" as const } : {})}
        />
      </Animated.View>
    </Animated.View>
  );
}

/**
 * Bringing agents from another app (`/new-agent/import`), pushed from Configurações › Importar e exportar: where they
 * come from. What a read finds opens over it on a screen of its own; back from there, this one.
 */
export function NewAgentImportScreen() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const imp = useAgentImport(orgId);
  useEffect(() => {
    const id = openAgentImport();
    return () => closeAgentImport(id);
  }, []);
  const planned = imp.planned;
  useEffect(() => {
    if (planned) router.push(IMPORT_PREVIEW_HREF);
  }, [planned]);
  return (
    <ListPage>
      <PageHead title={t("shell.importAgents")} lead={t("onboarding.import.lead")} />
      <View style={styles.stack}>
        <ImportPicker imp={imp} orgId={orgId} />
      </View>
    </ListPage>
  );
}

/**
 * What a read found (`/new-agent/import-preview`): the agents and what comes with them, to pick, and the bar's button
 * that brings them. Back drops the plan, to choose another file or reply.
 */
export function NewAgentImportPreviewScreen() {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const imp = useAgentImport(orgId);
  const leaveFlow = useLeaveFlow();
  const [busy, setBusy] = useState(false);
  // The person left this screen while the agents came: they arrived, as the toast says, and moving them now would
  // replace wherever they went.
  const left = useRef(false);
  useEffect(() => {
    // Opened with nothing read under it (its address on its own): back where it came from.
    if (!agentImportNow()?.plan) goBack();
    left.current = false;
    return () => {
      left.current = true;
      resetAgentImport();
    };
  }, []);
  const runImport = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const report = await imp.apply();
      if (!report) return;
      const ids = arrivedAgents(report);
      const counts = reportCounts(report, imp.picks.length);
      // Under Criar agente: its screens go too, without asking.
      finishNewAgent();
      successHaptic();
      const first = report.find((i) => i.kind === "agent" && i.targetId === ids[0]);
      // An image that didn't come this time (ADR 0282) is said, with how to bring it.
      const subtitle = [
        counts.retried > 0 ? t("onboarding.import.report.imagesRetry", { count: counts.retried }) : "",
        counts.capped > 0 ? t("onboarding.import.report.capped", { count: counts.capped }) : "",
      ]
        .filter(Boolean)
        .join(" ");
      toast({
        title: counts.partial
          ? t("mobile.newAgent.import.partial", counts)
          : ids.length > 0
            ? t("mobile.newAgent.import.arrived", { count: ids.length, name: first?.label ?? "" })
            : t("onboarding.import.report.title"),
        ...(subtitle ? { subtitle } : {}),
        ...(ids.length === 1 ? { agentId: ids[0] } : {}),
      });
      const land = landingOf(ids, { left: left.current });
      if (land?.how === "open") {
        leaveFlow();
        router.push(land.href);
      } else if (land) router.dismissTo(land.href);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ListPage
      bar={
        imp.planned && imp.picks.length > 0 ? (
          <Button
            variant="primary"
            wide
            label={t("onboarding.import.go", { count: imp.picks.length })}
            loading={busy}
            disabled={busy}
            onPress={() => void runImport()}
          />
        ) : null
      }
    >
      <PageHead title={t("shell.importAgents")} lead={t("onboarding.import.lead")} />
      <View style={styles.stack}>
        <ImportPreview imp={imp} orgId={orgId} />
      </View>
    </ListPage>
  );
}

/** Height of the sky cover, the bar's area included (the agent's page's). */
const COVER_HEIGHT = 250;
/** The agent's face, unframed, and the room under it at the cover's foot. */
const FACE = 96;
const COVER_FOOT = 14;
/** Where the agent's top sits in the cover. */
const FACE_TOP = COVER_HEIGHT - COVER_FOOT - FACE;
/** The bar's height where no stack measures one: the iPhone's. */
const PEEK_BAR = 44;
/** How far the bubble scrolls past the bar's foot before the bar takes the name as its title. */
const NAME_UNDER_BAR = 70;
/** A name idea is a 24-point tag: 10 more around it reach the 44 a finger needs. */
const IDEA_SLOP = 10;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: 16, paddingBottom: 32 },
  cardBody: { paddingBottom: 32 },
  // On the cards' edge, as the page's other blocks.
  head: { gap: 2, paddingTop: 10, paddingBottom: 16 },
  stack: { gap: 8 },
  gap: { height: 24 },
  // Not clipped: on a pull the sky grows up into the gap above the content.
  cover: { height: COVER_HEIGHT, alignItems: "center", justifyContent: "flex-end", paddingBottom: COVER_FOOT },
  page: { paddingHorizontal: SCREEN_X, paddingTop: 16 },
  // The bubble's words on a row's sides: "Hi, I'm", the name, the ideas, what it does and its @, 4 apart.
  bubble: { paddingHorizontal: GROUPED_ROW.padX, paddingVertical: 12, gap: 4 },
  // Android's text fields come with padding of their own: the words start on the bubble's side.
  name: { padding: 0 },
  // "Que tal" and three names as tags, wrapping on a narrow screen; 8 apart, the tags' own rhythm.
  ideas: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingVertical: 4 },
  what: { paddingVertical: 4, paddingHorizontal: 0, minHeight: 44, textAlignVertical: "top" },
  handle: { paddingTop: 4 },
  bare: { borderWidth: 0, borderRadius: 0, backgroundColor: "transparent" },
});
