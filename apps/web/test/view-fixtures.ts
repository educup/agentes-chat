import type { Approval, DesktopStatus } from "@agenteschat/client";
import type {
  SurfaceView,
  ViewActor,
  ViewApproval,
  ViewBoard,
  ViewConnect,
  ViewConnectAi,
  ViewScreen,
  ViewSecret,
  ViewTask,
} from "@agenteschat/client/lib/surface-view";
import { ADA_ID, type FakeState, NOW, ORG_ID } from "./fake-api";

/** What the pages opened from an outside chat show, for the tests and the stories: Acme's board, a task, Ada's screen. */

export const VIEW_TOKEN = "view-token-000000000000000000";

const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

export const viewOf = (kind: SurfaceView["kind"], over: Partial<SurfaceView> = {}): SurfaceView => ({
  kind,
  control: false,
  orgId: ORG_ID,
  orgName: "Acme",
  title:
    kind === "screen"
      ? "Ada's screen"
      : kind === "task"
        ? "#131 Fix the sign-in on Safari"
        : kind === "plan"
          ? "Plan for Acme"
          : kind === "secret"
            ? "Type OpenAI key privately"
            : kind === "connect_ai"
              ? "Connect an AI"
              : kind === "connect"
                ? "Connect Linear"
                : kind === "approval"
                  ? "Approve or refuse: Deploy to prod"
                  : "Tasks",
  agentId: kind === "screen" ? ADA_ID : null,
  agentName: kind === "screen" ? "Ada" : null,
  taskId: kind === "task" ? "00000000-0000-4000-8000-000000000131" : null,
  expiresAt: at(kind === "secret" ? 10 : kind === "screen" || kind === "plan" ? 30 : 60),
  closesInMs: (kind === "secret" ? 10 : kind === "screen" || kind === "plan" ? 30 : 60) * 60_000,
  locale: "en",
  surface: "Example Chat",
  ...over,
});

export const ADA: ViewActor = {
  type: "agent",
  id: ADA_ID,
  name: "Ada",
  appearance: { color: "violet", eyes: "happy", accessory: "none" },
};
export const WALTER: ViewActor = { type: "person", id: "u-walter", name: "Walter", appearance: null };
export const JOAO: ViewActor = { type: "person", id: "u-joao", name: "João", appearance: null };

const COLUMNS: ViewBoard["columns"] = [
  { id: "00000000-0000-4000-8000-0000000000c1", stage: "todo", name: null },
  { id: "00000000-0000-4000-8000-0000000000c2", stage: "in_progress", name: null },
  { id: "00000000-0000-4000-8000-0000000000c3", stage: "in_review", name: "Waiting on the client" },
  { id: "00000000-0000-4000-8000-0000000000c4", stage: "done", name: null },
];

const card = (
  number: number,
  title: string,
  column: number,
  over: Partial<ViewTask> = {},
): ViewBoard["tasks"][number] => ({
  id: `00000000-0000-4000-8000-000000000${number}`,
  number,
  title,
  status: COLUMNS[column]?.stage ?? "todo",
  columnId: COLUMNS[column]?.id ?? null,
  boardRank: number,
  priority: "normal",
  assignees: [],
  working: false,
  blocked: false,
  ...over,
});

export const BOARD: ViewBoard = {
  columns: COLUMNS,
  tasks: [
    card(131, "Fix the sign-in on Safari", 1, { assignees: [ADA, WALTER], working: true, priority: "high" }),
    card(128, "Write the March report", 0, { assignees: [JOAO] }),
    card(133, "Renew the `acme.example.com` certificate before it runs out on the 30th", 0),
    card(127, "Price list for the new plans", 2, { assignees: [WALTER, JOAO, ADA] }),
    card(120, "Welcome email", 3, { assignees: [ADA] }),
  ],
};

export const TASK: ViewTask = {
  ...(BOARD.tasks[0] as ViewBoard["tasks"][number]),
  description: "People on Safari 17 tap Sign in and nothing happens.\nIt works on Chrome and Firefox.",
  dueDate: null,
  criteria: [
    { text: "Sign-in works on Safari 17", done: true },
    { text: "An automated test covers it", done: false },
  ],
  work: {
    agent: ADA,
    state: "running",
    since: at(-12),
    steps: [
      { tool: "browser_open", at: at(-9) },
      { tool: "run_code", at: at(-4) },
    ],
  },
  activity: [
    {
      id: "a1",
      kind: "event",
      text: "created the task",
      textCode: "created",
      createdAt: at(-300),
      author: WALTER,
      assignee: null,
    },
    {
      id: "a2",
      kind: "event",
      text: "assigned Ada",
      textCode: "assigned",
      createdAt: at(-290),
      author: WALTER,
      assignee: ADA,
    },
    {
      id: "a3",
      kind: "comment",
      text: "The cookie is dropped by Safari's tracking prevention. I'm moving the session to a first-party cookie.",
      createdAt: at(-30),
      author: ADA,
      assignee: null,
    },
  ],
  files: [
    { id: "00000000-0000-4000-8000-0000000000f1", title: "safari-console.png" },
    { id: "00000000-0000-4000-8000-0000000000f2", title: "Sign-in flow.pdf" },
  ],
  messages: [
    {
      id: "00000000-0000-4000-8000-0000000000m1",
      author: WALTER,
      body: "Does this need a release, or does it go out with the next deploy?",
      createdAt: at(-20),
    },
    {
      id: "00000000-0000-4000-8000-0000000000m2",
      author: ADA,
      body: "It goes out with the next deploy.",
      createdAt: at(-18),
    },
  ],
};

const STATUS: DesktopStatus = {
  available: true,
  reason: null,
  detail: null,
  running: true,
  startedAt: at(-60),
  controllerUserId: null,
  handoff: null,
  viewers: 1,
  canControl: true,
  controlRefusal: null,
  held: false,
  browserOnDesktop: false,
};

export const screenOf = (over: Partial<DesktopStatus> = {}): ViewScreen => ({
  me: "u-walter",
  status: { ...STATUS, ...over },
});

const BACK = { surface: "Example Chat", backUrl: "https://chat.example.com/open?text=" };

/** A secret view's page that saves a key in the Vault, for Ada and Atlas. */
export const SECRET_FOR_VAULT: ViewSecret = {
  draft: {
    kind: "key",
    title: "OpenAI key",
    website: null,
    username: null,
    keyName: "MY_OPENAI_API_KEY",
    scope: "personal",
    canTeam: true,
    agents: ["Ada", "Atlas"],
    replaces: { personal: false, team: false },
  },
  request: null,
  agent: null,
  ...BACK,
};

/** A secret view's page that answers Ada's request for a site's password. */
export const SECRET_FOR_REQUEST: ViewSecret = {
  draft: null,
  request: {
    id: "00000000-0000-4000-8000-00000000a5c1",
    agentId: ADA_ID,
    channelId: "00000000-0000-4000-8000-00000000c4a1",
    threadId: null,
    messageId: null,
    requestedForUserId: "u-walter",
    name: "ACME_PASSWORD",
    label: "Acme admin",
    purpose: "Sign in to export the report",
    target: { kind: "site", site: "https://acme.example.com" },
    site: "https://acme.example.com",
    machineId: null,
    publicKey: "BPAKE0000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    status: "pending",
    expiresAt: at(15),
    deliveredAt: null,
    removed: false,
    endReason: null,
    supersededBy: null,
    replaces: false,
    username: "walter@acme.example.com",
    codeDigits: null,
  },
  agent: "Ada",
  ...BACK,
};

/** A connect_ai page offered for Ada and Atlas, to someone who may also add the workspace's key. */
/** The workspace's computer a plan signs in on, where every plan runs. */
export const VIEW_COMPUTER: NonNullable<ViewConnectAi["computer"]> = {
  machineId: "00000000-0000-4000-8000-0000000000e1",
  name: "Acme's computer",
  os: "linux",
  online: true,
  keys: true,
  canAdd: true,
  brains: {
    claude_code: true,
    codex: true,
    cursor: true,
    opencode: true,
    grok: true,
    antigravity: true,
    devin: true,
  },
  off: {},
};

export const CONNECT_AI: ViewConnectAi = {
  what: null,
  provider: null,
  canKey: true,
  agents: ["Ada", "Atlas"],
  computer: VIEW_COMPUTER,
  have: null,
  ...BACK,
};

/** A connect page for the team's Linear. */
export const CONNECT_LINEAR: ViewConnect = {
  connector: "linear",
  label: "Linear",
  personal: false,
  way: "oauth",
  ...BACK,
};

/** A connect page for a database, whose connection string is typed on it. */
export const CONNECT_DATABASE: ViewConnect = {
  connector: "database",
  label: "Postgres",
  personal: false,
  way: "database",
  ...BACK,
};

/** Ada's request to deploy, waiting on the person, as its approval page shows it. */
export const APPROVAL: ViewApproval = {
  approval: {
    id: "00000000-0000-4000-8000-0000000000b1",
    agentId: ADA_ID,
    tool: "deploy_app",
    scope: "",
    title: "Deploy to prod",
    detail: "",
    params: { target: "prod" },
    kind: "deploy_app",
    titleParams: {},
    status: "pending",
    why: "The release passed every check.",
    connector: null,
    email: null,
    canDecide: true,
  } as unknown as Approval,
  agent: "Ada",
  ...BACK,
};

/** The fake server's page for a link: the view, and what it reads. */
export const viewState = (
  kind: SurfaceView["kind"],
  over: Partial<NonNullable<FakeState["view"]>> = {},
): NonNullable<FakeState["view"]> => ({
  token: VIEW_TOKEN,
  view: viewOf(kind),
  board: BOARD,
  tasks: [TASK],
  ...(kind === "screen" ? { screen: screenOf() } : {}),
  ...(kind === "plan"
    ? { plan: { orgName: "Acme", held: true, surface: "Example Chat", backUrl: "https://chat.example.com/open?text=" } }
    : {}),
  ...(kind === "secret" ? { secret: SECRET_FOR_VAULT } : {}),
  ...(kind === "connect_ai" ? { connectAi: CONNECT_AI } : {}),
  ...(kind === "connect" ? { connect: CONNECT_LINEAR } : {}),
  ...(kind === "approval" ? { approval: APPROVAL } : {}),
  ...over,
});
