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
