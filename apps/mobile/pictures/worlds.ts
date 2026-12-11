import type { ApiClient, Approval, CodeSession, DriveFolder } from "@agenteschat/client";
import { lineOf, lodiOffers, OPEN_PAGE_WHY, openPageOffer } from "../../web/stories/chat/open-page";
import { lodiViews, VIEW_TASK_TITLE, viewTask } from "../../web/stories/chat/view-chips";
import {
  ADA_ID,
  ATLAS_ID,
  ENG_ID,
  type FakeState,
  GENERAL_ID,
  LODI_ID,
  meWithRole,
  NOW,
  ORG_ID,
  seedDm,
  withExamplePersonalKeys,
  withPersonalAgents,
} from "../../web/test/fake-api";
import type { FakeSocket } from "../../web/test/fake-socket";
import { notification } from "../../web/test/fakes/notifications";

/**
 * A made-up workspace a shot opens in (`screens.ts`), on the web tests' fake server seeded in English, as the web's
 * screen stories have it (`apps/web/stories/app.tsx`). Names only from that seed (Acme, Walter, João, Ada, Atlas) and
 * addresses at example.com.
 */
export type World = {
  signedIn: boolean;
  /** The fake's own sample files, wiki pages, skills and routines; off: none. */
  samples?: boolean;
  /** Changes the seeded (English) state; its return value replaces it. */
  state?: (state: FakeState) => FakeState | undefined;
  /** Seeds the fake's parts that FakeState has no field for, by wrapping the api (synchronously). */
  prepare?: (api: ApiClient) => void;
  /** Frames pushed on the first socket once it is open (an agent at work: `agent.run`). */
  live?: (socket: FakeSocket) => void;
};

export const DESIGN_ID = "00000000-0000-4000-8000-0000000000c3";
export const DM_ADA_ID = `dm-${ADA_ID}`;
export const QUESTION_ID = "n-question";
export const REPORTS_FOLDER_ID = "folder-reports";
export const EMPTY_FOLDER_ID = "folder-empty";
/** Stands for the first sample file, whose id the fake makes up as it seeds. */
export const FIRST_FILE_ID = "file-first";
export const FAILED_SESSION_ID = "s-failed";
export const DM_LODI_ID = `dm-${LODI_ID}`;
/** The threads of #general where Lodi answered with an offer to open a screen, by what each one shows. */
export const OFFER_THREADS = {
  none: "t-none",
  roles: "t-roles",
  long: "t-long",
  agent: "t-agent",
  channel: "t-channel",
} as const;

const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function team(state: FakeState) {
  state.channels.push({
    id: DESIGN_ID,
    name: "design",
    topic: "Screens, icons and copy",
    visibility: "public",
    isMember: true,
    createdAt: ago(9000),
  });
  state.channelMembers[DESIGN_ID] = [
    { type: "person", id: "u-walter" },
    { type: "person", id: "u-joao" },
  ];
  seedDm(state, { type: "agent", id: ADA_ID }, { ago: 12, unread: 1, body: "The weekly report is in the Drive." });
  const reply = (id: string, author: { type: "person" | "agent"; id: string }, body: string, minutes: number) => ({
    id,
    channelId: ENG_ID,
    threadId: "m-1",
    author,
    body,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: ago(minutes),
  });
  state.messages.push(
    reply("m-1-r0", { type: "person", id: "u-walter" }, "Only on the phone, or on the web too?", 50),
    reply("m-1-r1", { type: "agent", id: ADA_ID }, "The fix is ready and reviewed: tokens compare in seconds now.", 32),
    reply("m-1-r2", { type: "person", id: "u-joao" }, "Can we ship it today?", 30),
  );
  state.notifications = [
    notification({
      id: QUESTION_ID,
      kind: "agent_question",
      waiting: true,
      actors: [{ type: "agent", id: ADA_ID }],
      source: { channelId: ENG_ID, threadId: "m-1", messageId: "m-2", questionId: "q-1" },
      latest: { title: "Ship the login fix today or wait for Monday?", text: "The fix is ready and reviewed." },
      createdAt: ago(4),
      updatedAt: ago(4),
    }),
    notification({
      id: "n-ap",
      kind: "approval",
      waiting: true,
      actors: [{ type: "agent", id: ATLAS_ID }],
      source: { approvalId: "ap-deploy", channelId: ENG_ID },
      latest: { title: "Run deploy workflow", text: "The 500 errors came back after release 2.14." },
      createdAt: ago(14),
      updatedAt: ago(14),
    }),
    notification({
      id: "n-thread",
      kind: "thread_reply",
      actors: [
        { type: "user", id: "u-joao" },
        { type: "agent", id: ADA_ID },
      ],
      count: 2,
      source: { channelId: ENG_ID, threadId: "m-1", label: "Login 401" },
      latest: { text: "Can we ship it today?" },
      createdAt: ago(30),
      updatedAt: ago(30),
    }),
  ];
  return state;
}

/**
 * Two folders with fixed ids, the first holding the first two sample files, and a fixed id for the first file (the fake
 * makes its files' ids up as it seeds them).
 */
function drive(api: ApiClient) {
  const files = api.artifacts;
  const list = files.list.bind(files);
  const real = files.folders.bind(files);
  const made = (id: string, name: string): DriveFolder => ({
    id,
    name,
    parentId: null,
    createdBy: { type: "person", id: "u-walter" },
    createdAt: ago(600),
    updatedAt: ago(600),
  });
  let placed: Promise<unknown> | null = null;
  const place = () =>
    (placed ??= list(ORG_ID).then((all) =>
      files.move(
        ORG_ID,
        all.slice(0, 2).map((f) => f.id),
        REPORTS_FOLDER_ID,
      ),
    ));
  files.folders = async (orgId) => {
    await place();
    return [...(await real(orgId)), made(REPORTS_FOLDER_ID, "Reports"), made(EMPTY_FOLDER_ID, "Archive")];
  };
  files.list = async (orgId, filters) => {
    await place();
    return list(orgId, filters);
  };
  const get = files.get.bind(files);
  files.get = async (orgId, id, version) =>
    get(orgId, id === FIRST_FILE_ID ? ((await list(orgId))[0]?.id ?? id) : id, version);
}

/**
 * A page of messages read with `onCards` hands over the approvals its messages' cards ask for, each as its own read
 * gives it, before the page returns: what the server answers to `include=cards`. Without them an approval card mounts
 * empty and grows after the conversation has placed itself at its end, which then rests short of it.
 */
export function pageCards(api: ApiClient) {
  const chat = api.chat;
  const messages = chat.messages.bind(chat);
  chat.messages = async (orgId, channelId, options = {}) => {
    const page = await messages(orgId, channelId, options);
    if (options.onCards) {
      const ids = new Set(page.flatMap((m) => (typeof m.meta?.approvalId === "string" ? [m.meta.approvalId] : [])));
      const read = await Promise.all([...ids].map((id) => api.approvals.get(orgId, id).catch(() => null)));
      const approvals = read.filter((a): a is Approval => a !== null);
      options.onCards({ artifacts: [], polls: [], choices: [], blocks: [], approvals });
    }
    return page;
  };
}

/**
 * Lodi's offers to open a screen: the one with a reason in its DM, each other in a thread of #general it answered.
 * Walter is a member there who may not change roles, so the roles offer reads who can't.
 */
function offers(state: FakeState) {
  team(state);
  lodiOffers(state, { page: "vault", why: OPEN_PAGE_WHY.vault });
  meWithRole(state, []);
  state.channelMembers[GENERAL_ID]?.push({ type: "agent", id: LODI_ID });
  const thread = (root: string, ask: string, params: Record<string, string>) => [
    lineOf(root, GENERAL_ID, { type: "person", id: "u-walter" }, `@lodi ${ask}`, 2, { mentionedAgentIds: [LODI_ID] }),
    openPageOffer(`${root}-offer`, GENERAL_ID, params, undefined, { threadId: root }),
  ];
  state.messages.push(
    ...thread(OFFER_THREADS.none, "where are the saved passwords?", { page: "vault" }),
    ...thread(OFFER_THREADS.roles, "can Reviewers merge now?", { page: "roles", why: OPEN_PAGE_WHY.roles }),
    ...thread(OFFER_THREADS.long, "can Ada and Atlas use Linear?", { page: "connectors", why: OPEN_PAGE_WHY.long }),
    ...thread(OFFER_THREADS.agent, "which repositories may Ada change?", {
      page: "agent",
      agentId: ADA_ID,
      why: OPEN_PAGE_WHY.agent,
    }),
    ...thread(OFFER_THREADS.channel, "can Ada answer here?", {
      page: "channel",
      channelId: GENERAL_ID,
      why: OPEN_PAGE_WHY.channel,
    }),
  );
  return state;
}

/** The team's api: the Drive's folders, and #eng's thread kept as the server keeps one a reply opened. */
function teamApi(api: ApiClient) {
  drive(api);
  void (
    api.threads as ApiClient["threads"] & { openByReply(o: string, t: string, at: string): Promise<void> }
  ).openByReply(ORG_ID, "m-1", ago(50));
}

/** Lodi's reply that sent the board, a task titled `title` and Ada's screen on the outside chat, in its DM. */
const views = (title: string): World => ({
  signedIn: true,
  state: (state) => lodiViews(team(state)),
  prepare: (api) => {
    teamApi(api);
    viewTask(api, title);
  },
});

export const WORLDS: Record<string, World> = {
  "personal-agents-admin": { signedIn: true, state: withPersonalAgents },
  "personal-keys": { signedIn: true, prepare: withExamplePersonalKeys },
  team: { signedIn: true, state: team, prepare: teamApi },
  offers: { signedIn: true, state: offers, prepare: teamApi },
  /** The team on a server with personal agents (ADR 0283): Walter's own Dot, and João's mentioned in #eng. */
  "personal-agents": {
    signedIn: true,
    state: (state) => withPersonalAgents(team(state)),
    prepare: teamApi,
  },
  views: views(VIEW_TASK_TITLE.long),
  "views-worst": views(VIEW_TASK_TITLE.worst),
  "first-day": {
    signedIn: true,
    samples: false,
    state: (state) => {
      state.messages = [];
      state.agents = [];
      state.approvals = [];
      state.runs = [];
      state.notifications = [];
      for (const id of Object.keys(state.channelMembers))
        state.channelMembers[id] = (state.channelMembers[id] ?? []).filter((m) => m.type === "person");
      return state;
    },
  },
  working: {
    signedIn: true,
    state: (state) => {
      team(state);
      state.activeRuns = {
        [ENG_ID]: [
          {
            runId: "r-live",
            agentId: ADA_ID,
            channelId: ENG_ID,
            threadId: "m-1",
            status: "running",
            triggerMessageId: "m-1",
            startedAt: ago(1),
            createdAt: ago(1),
          },
        ],
      };
      return state;
    },
    prepare: (api) => {
      teamApi(api);
      // The fake has "working now" only beside a task manager; the phone's lists read just this.
      api.working = {
        list: async () => [
          {
            runId: "r-live",
            agentId: ADA_ID,
            channelId: ENG_ID,
            channelKind: "channel",
            channelName: "eng",
            threadId: "m-1",
            status: "running",
            startedAt: ago(1),
            createdAt: ago(1),
            label: "Login 401",
          },
        ],
      };
    },
  },
  /**
   * The notices, seen by Walter as a member: the workspace with no AI yet (Connect), Ada with none in her DM (João's
   * agent, so no way out of his), and a code session whose worktree couldn't be prepared (Try again).
   */
  failures: {
    signedIn: true,
    state: (state) => {
      team(state);
      state.aiStatus = {
        any: false,
        agents: state.agents.map((a) => ({ agentId: a.id, state: "no_ai" as const, reason: "no_key" as const })),
      };
      const org = state.me?.organizations[0];
      if (org) org.role = "member";
      const walter = state.members.find((m) => m.userId === "u-walter");
      if (walter) walter.role = "member";
      return state;
    },
    prepare: (api) => {
      teamApi(api);
      const failed: CodeSession = {
        id: FAILED_SESSION_ID,
        channelId: ENG_ID,
        rootId: "m-1",
        title: "Migrate the invoice job",
        repo: "acme/shop",
        branch: `agent/${FAILED_SESSION_ID}`,
        baseBranch: "main",
        baseFrom: null,
        agentId: ADA_ID,
        machineId: null,
        worktree: { state: "failed", error: "The repository could not be cloned.", errorCode: "github_access" },
        local: false,
        pr: null,
        stat: { files: 0, added: 0, removed: 0, at: null },
        plan: null,
        work: "failed",
        createdBy: "u-walter",
        createdAt: ago(120),
        lastAt: ago(5),
      };
      api.code.get = async () => failed;
    },
  },
  "signed-out": { signedIn: false },
};
