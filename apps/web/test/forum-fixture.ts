import type { ApiClient } from "@agenteschat/client";
import type { ForumPost, SettingsView } from "@agenteschat/client/lib/forum";
import { ENG_ID, type FakeState } from "./fake-api";

export function seedForum(state: FakeState) {
  const channel = state.channels.find((x) => x.id === ENG_ID);
  const root = state.messages.find((x) => x.id === "m-1");
  if (!channel || !root) throw new Error("Missing forum fixture");
  channel.layout = "forum";
  const post: ForumPost = {
    title: "Planning the next release",
    tags: ["Design"],
    status: "open",
    priority: "high",
    pinned: true,
    fields: {},
    assigneeId: null,
    solutionId: null,
    templateId: null,
  };
  root.meta = { forum: post };
  return root;
}
export function forumFixture(api: ApiClient, state: FakeState) {
  const settings: SettingsView = {
    layout: "forum",
    canManage: true,
    tags: ["Design", "Feedback"],
    rules: [],
    templates: [{ id: "question", name: "Question", fields: [{ id: "goal", label: "Goal", required: true }] }],
  };
  const root = seedForum(state);
  api.forum = () => ({
    settings: async () => settings,
    save: async (patch) => Object.assign(settings, patch),
    list: async () => ({ messages: [root] }),
    create: async (input) => ({ ...root, body: input.content }),
    patch: async (_, data) => {
      Object.assign(root.meta?.forum as ForumPost, data);
      return { ...root };
    },
  });
}

export function seedDecision(state: FakeState, patch: Record<string, unknown> = {}) {
  const reply = state.messages.find((m) => m.id === "m-2");
  if (!reply) throw new Error("Missing agent reply");
  reply.threadId = "m-1";
  reply.body = "Review the proposed change.";
  const approval = {
    title: "Update the plan",
    preview: "  **Plan**\n[Tomorrow](https://example.com)  ",
    operation_id: "draft_0123456789",
    requester_id: state.me?.user.id,
    expires_at: new Date(Date.now() + 900000).toISOString(),
    status: "pending",
    ...patch,
  };
  reply.meta = { approval };
  return approval;
}
