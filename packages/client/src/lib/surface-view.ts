import type { HttpApi } from "../api/client";
import { ApiError } from "../api/http";
import type {
  AccountLoginStatus,
  AiComputer,
  Approval,
  Credential,
  DesktopStatus,
  IssueActivity,
  IssuePriority,
  IssueStatus,
  MachineAccount,
  MachineAccountKind,
  SecretBox,
  SecretRequest,
} from "../api/types";

/*
 * A page opened from a link in an outside chat (the server's `/api/app/view/*`): what it shows and how it asks for
 * it. No sign-in: the link's token is traded for a secret the page keeps and sends as a bearer.
 */

export type SurfaceViewKind = "screen" | "board" | "task" | "plan" | "secret" | "connect_ai" | "connect" | "approval";

/** A view's page path segment (`/v/connect-ai`), as the server mints its links (`viewPath`). */
export const viewSlug = (kind: SurfaceViewKind) => kind.replaceAll("_", "-");

/** A view a reply sent a link to on the outside chat, as the message keeps it (`meta.views`): what it opens there. */
export interface SurfaceViewRef {
  kind: SurfaceViewKind;
  /** The agent whose screen it is, the task, or the workspace for its board. */
  id: string;
  /** A task's number: the app opens a task by it. */
  number?: number;
}

const VIEW_KINDS: readonly string[] = ["screen", "board", "task"] satisfies SurfaceViewKind[];

/** `meta.views`: the reply's buttons to the same pages in the app, one per view, a task only with its number. */
export function viewRefsOf(meta: Record<string, unknown> | null | undefined): SurfaceViewRef[] {
  const list = Array.isArray(meta?.views) ? (meta.views as unknown[]) : [];
  return list.flatMap((v) => {
    const { kind, id, number } = (v ?? {}) as { kind?: unknown; id?: unknown; number?: unknown };
    if (typeof kind !== "string" || !VIEW_KINDS.includes(kind) || typeof id !== "string") return [];
    if (kind !== "task") return [{ kind: kind as SurfaceViewKind, id }];
    return typeof number === "number" && Number.isInteger(number) && number > 0
      ? [{ kind: "task" as const, id, number }]
      : [];
  });
}

export interface SurfaceView {
  kind: SurfaceViewKind;
  /** A screen's page whose person took control on it. */
  control: boolean;
  orgId: string;
  orgName: string;
  title: string;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  expiresAt: string;
  /** How long until then, from the server's answer: a phone's own clock may be wrong. */
  closesInMs: number;
  locale: string;
  surface: string;
}

export interface ViewActor {
  type: "person" | "agent";
  id: string;
  name: string;
  appearance: { color: string; eyes: string; accessory: string } | null;
}

export interface ViewBoardTask {
  id: string;
  number: number;
  title: string;
  status: IssueStatus;
  columnId: string | null;
  boardRank: number;
  priority: IssuePriority;
  assignees: ViewActor[];
  working: boolean;
  blocked: boolean;
}

export interface ViewBoardColumn {
  id: string;
  stage: IssueStatus;
  name: string | null;
}

export interface ViewBoard {
  columns: ViewBoardColumn[];
  tasks: ViewBoardTask[];
}

export interface ViewTask extends ViewBoardTask {
  description: string;
  dueDate: string | null;
  criteria: { text: string; done: boolean }[];
  work: {
    agent: ViewActor | null;
    state: "running" | "waiting_approval" | "waiting_input" | "stalled";
    since: string;
    steps: { tool: string; detail?: string; at: string; outcome?: "refused" | "waiting" }[];
    reason?: "failed" | "canceled" | "budget";
  } | null;
  activity: (Pick<IssueActivity, "id" | "kind" | "text" | "textCode" | "textParams" | "auto" | "createdAt"> & {
    author: ViewActor | null;
    assignee: ViewActor | null;
  })[];
  files: { id: string; title: string }[];
  messages: { id: string; author: ViewActor | null; body: string; createdAt: string }[];
}

/** A plan view's workspace, and whether it still waits for its plan. */
export interface ViewPlan {
  orgName: string;
  held: boolean;
  surface: string;
  /** Opens the outside chat with nothing typed. */
  backUrl: string;
}

/** A secret view's page: what it saves in the Vault, or the agent's request it answers. */
export interface ViewSecret {
  draft: {
    kind: "login" | "key";
    title: string;
    website: string | null;
    username: string | null;
    keyName: string | null;
    scope: "personal" | "team";
    /** The person may keep it as the team's. */
    canTeam: boolean;
    /** The agents that may use it, by name. */
    agents: string[];
    /** Per scope: saving there replaces a value already in the Vault, with the draft's username; its access stays. */
    replaces: Record<"personal" | "team", boolean>;
  } | null;
  request: SecretRequest | null;
  /** The agent that asked, by name. */
  agent: string | null;
  surface: string;
  /** Opens the outside chat with nothing typed. */
  backUrl: string;
}

/** The value typed on a secret view's page, with the username and scope it shows. */
export interface ViewSecretValue {
  value: string;
  username?: string;
  scope?: "personal" | "team";
}

/** A `connect_ai` page: the way offered first, whether the person may add the workspace's key, the way back. */
export interface ViewConnectAi {
  what: "claude" | "chatgpt" | "api_key" | null;
  provider: string | null;
  /** The person may add the workspace's API key. */
  canKey: boolean;
  /** The agents that think with a plan once signed in, by name. */
  agents: string[];
  /** The computer a plan signs in on, as "Contas de IA" lists it; null where there is none. */
  computer: ViewComputer | null;
  /** What the person already has for the offered agents, as `existingAi` reads it; null where they may not choose. */
  have: ViewHave | null;
  surface: string;
  backUrl: string;
}

/** The first offered agent's accounts and the workspace's keys the person may give it (`ViewConnectAi.have`). */
export interface ViewHave {
  accounts: MachineAccount[];
  account: string | null;
  canUseOthersPlans: boolean;
  keys: Credential[];
  /** The first offered agent's owner: their own plan on it is no one else's lent to it. */
  ownerId: string | null;
}

/** What a `connect_ai` page saves, as the app's key and "Outro provedor" forms do; a maker's key needs no `label`. */
export type ViewKey = Omit<Parameters<HttpApi["agents"]["addCredential"]>[1], "label"> & { label?: string };

/** A row of `ViewHave` a `connect_ai` page uses: an account (`move`: taken from the agent on it), or a key. */
export type ViewHaveUse = { account: string; move?: boolean } | { credentialId: string };

export type ViewComputer = Pick<
  AiComputer,
  "machineId" | "name" | "os" | "online" | "keys" | "canAdd" | "brains" | "off"
>;

/** A plan's sign-in a `connect_ai` page begins: any the app signs in, `provider` as `beginAccountLogin` takes it. */
export interface ViewSignIn {
  kind: MachineAccountKind;
  provider?: string;
}

/** A `connect_ai` page's sign-in, once done: the agents offered that think with it now, and those it couldn't move. */
export type ViewSignInStatus = AccountLoginStatus & { moved?: string[]; notMoved?: string[] };

/** A `connect` page: the app, whose connection it makes, and how it connects. */
export interface ViewConnect {
  connector: string;
  label: string;
  personal: boolean;
  way: "oauth" | "database";
  surface: string;
  backUrl: string;
}

/** What a `connect` page sends back from the provider: its state and code, or a mailbox's word that it connected. */
export type ViewConnectReturn = { state: string; code: string } | { mail: "connected" };

/** An approval page: the request as the app's card shows it. */
export interface ViewApproval {
  approval: Approval;
  agent: string | null;
  surface: string;
  backUrl: string;
}

export interface ViewScreen {
  /** The person the page is for. */
  me: string;
  status: DesktopStatus;
}

/**
 * How a page ended, for the one screen that says so: the link ran out, a page of it already did what it is for, or
 * its time was up.
 */
export type ViewEnd = "gone" | "done" | "closed";

/** What an error of the page's calls means for it: an end, or null for one worth trying again. */
export function viewEnd(error: unknown, opened: boolean): ViewEnd | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "view.done") return "done";
  if (error.code === "view.gone") return opened ? "closed" : "gone";
  return null;
}

/** The page's calls, each carrying its secret (`ApiClient.views`, bound to one page's session). */
export function viewApiOf(views: HttpApi["views"], session: string) {
  return {
    me: () => views.me(session),
    board: () => views.board(session),
    task: (taskId: string) => views.task(session, taskId),
    screen: () => views.screen(session),
    plan: () => views.plan(session),
    billingLink: () => views.billingLink(session),
    secret: () => views.secret(session),
    saveSecret: (input: ViewSecretValue) => views.saveSecret(session, input),
    answerSecret: (input: { box: SecretBox; keep?: ViewSecretValue }) => views.answerSecret(session, input),
    declineSecret: () => views.declineSecret(session),
    connectAi: () => views.connectAi(session),
    saveKey: (input: ViewKey) => views.saveKey(session, input),
    endpointModels: (input: Parameters<HttpApi["agents"]["endpointModels"]>[1]) => views.endpointModels(session, input),
    pickHave: (input: ViewHaveUse) => views.pickHave(session, input),
    beginSignIn: (input: ViewSignIn) => views.beginSignIn(session, input),
    cancelSignIn: (loginId: string) => views.cancelSignIn(session, loginId),
    sendSignInCode: (loginId: string, box: SecretBox) => views.sendSignInCode(session, loginId, box),
    signInStatus: (loginId: string) => views.signInStatus(session, loginId),
    connect: () => views.connect(session),
    startConnect: () => views.startConnect(session),
    completeConnect: (input: ViewConnectReturn) => views.completeConnect(session, input),
    connectDatabase: (url: string) => views.connectDatabase(session, url),
    approval: () => views.approval(session),
    decide: (input: { decision: "approve" | "refuse"; reason?: string }) => views.decide(session, input),
    takeover: () => views.takeover(session),
    done: () => views.done(session),
  };
}

export type ViewApi = ReturnType<typeof viewApiOf>;

/** The subprotocols a page's socket to its screen names: the marker, then its secret (a socket sends no header). */
export const viewSocketProtocols = (session: string) => ["agentes.view", session];

/** The board's columns in order, each with its tasks as the board ranks them. */
export function viewColumns(board: ViewBoard): (ViewBoardColumn & { tasks: ViewBoardTask[] })[] {
  return board.columns.map((column) => ({
    ...column,
    tasks: board.tasks
      .filter((t) => (t.columnId ?? board.columns.find((c) => c.stage === t.status)?.id) === column.id)
      .sort((a, b) => a.boardRank - b.boardRank),
  }));
}
