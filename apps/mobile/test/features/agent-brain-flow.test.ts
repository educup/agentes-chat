import { describe, expect, test } from "bun:test";
import {
  addAccountOffers,
  agentAddAccountHref,
  agentAiHref,
  agentKeyHref,
  agentSignInHref,
  BRAIN_LIST,
  brainFlowHrefs,
  brainStepHref,
  brainStepOf,
  opensAgentBrain,
} from "../../src/features/ai/brain-flow";
import { answerOnce, askOf, connectAiStartHref } from "../../src/features/ai/connect-flow";
import { changesAgentAi } from "../../src/features/shared/owner";

/**
 * An agent's own brain screens as the one place an account is added for it, as the web's "Who thinks" (ADR 0032 §5):
 * "Thinks with", its "Add account" and Connect an AI's key or plan page as the step after it, each a pushed screen. A
 * notice about one agent opens them at the step it asked for, for whoever may change its AI. Each decision is a value
 * from `brain-flow.ts`, `connect-flow.ts` or `shared/owner.ts`, the screens' only source of them.
 */

const members = new Map([
  ["u1", { roleIds: [] }],
  ["u2", { roleIds: ["r-sales"] }],
]);

describe("who may change an agent's AI", () => {
  test("its owner by name or by role and who manages it; nobody else, and the right hand keeps its own settings", () => {
    expect(changesAgentAi(members, "u1", { ownerUserId: "u1" })).toBe(true);
    expect(changesAgentAi(members, "u1", { ownerUserId: "u9", owns: true })).toBe(true);
    // A role that answers for it, read from the person's roles when the server doesn't say.
    expect(changesAgentAi(members, "u2", { ownerRoleId: "r-sales" })).toBe(true);
    expect(changesAgentAi(members, "u1", { ownerRoleId: "r-sales" })).toBe(false);
    // Who manages it (the server's `canManage`), owner or not.
    expect(changesAgentAi(members, "u1", { ownerUserId: "u9", canManage: true })).toBe(true);
    expect(changesAgentAi(members, "u1", { ownerUserId: "u9" })).toBe(false);
    expect(changesAgentAi(members, "u1", undefined)).toBe(false);
    expect(changesAgentAi(members, null, { ownerUserId: "u1" })).toBe(false);
    // A notice opens the brain screens for them, never for the right hand.
    expect(opensAgentBrain({ ownerUserId: "u1" }, "u1", members)).toBe(true);
    expect(opensAgentBrain({ ownerUserId: "u1", builtin: "right_hand", canManage: true }, "u1", members)).toBe(false);
    expect(opensAgentBrain({ ownerUserId: "u9" }, "u1", members)).toBe(false);
  });
});

describe("the step a notice lands on", () => {
  const may = { keys: true, hold: false };
  test("a key on the key's page with its maker, Claude or ChatGPT on its sign-in, anything else on the list", () => {
    expect(brainStepOf({ intent: "api_key", provider: "openai" }, may)).toEqual({ at: "key", provider: "openai" });
    expect(brainStepOf({ intent: "api_key" }, may)).toEqual({ at: "key" });
    expect(brainStepOf({ intent: "claude" }, may)).toEqual({ at: "plan", plan: "claude" });
    expect(brainStepOf({ intent: "chatgpt" }, may)).toEqual({ at: "plan", plan: "chatgpt" });
    expect(brainStepOf({ intent: "task" }, may)).toEqual(BRAIN_LIST);
    expect(brainStepOf({}, may)).toEqual(BRAIN_LIST);
    // The plan a card names (the computer's own sign-in of that CLI isn't there): its sign-in.
    expect(brainStepOf({ intent: "task", plan: "gemini" }, may)).toEqual({ at: "plan", plan: "gemini" });
    expect(brainStepOf({ plan: "nonsense" }, may)).toEqual(BRAIN_LIST);
  });

  test("a key for who doesn't add the workspace's keys stops on Add account; on a billing hold, the list", () => {
    expect(brainStepOf({ intent: "api_key", provider: "openai" }, { keys: false, hold: false })).toEqual({ at: "add" });
    expect(brainStepOf({ intent: "api_key" }, { keys: true, hold: true })).toEqual(BRAIN_LIST);
    expect(brainStepOf({ intent: "claude" }, { keys: true, hold: true })).toEqual(BRAIN_LIST);
  });
});

describe("the screens a notice pushes", () => {
  test("the list alone; or the screens under the step in place and the step sliding in, the message with each", () => {
    expect(brainFlowHrefs("a1", BRAIN_LIST)).toEqual(["/agent-ai/a1"]);
    expect(brainFlowHrefs("a1", BRAIN_LIST, "m1")).toEqual(["/agent-ai/a1?from=m1"]);
    expect(brainFlowHrefs("a1", { at: "add" }, "m1")).toEqual([
      "/agent-ai/a1?from=m1&adding=1&still=1",
      "/agent-add-account/a1?from=m1",
    ]);
    expect(brainFlowHrefs("a1", { at: "key", provider: "openai" }, "m1")).toEqual([
      "/agent-ai/a1?from=m1&adding=1&still=1",
      "/agent-add-account/a1?from=m1&still=1",
      // Its screen goes back past Add account to the list once the key is saved.
      "/agent-key/a1?provider=openai&from=m1&back=2",
    ]);
    expect(brainFlowHrefs("a1", { at: "plan", plan: "chatgpt" })).toEqual([
      "/agent-ai/a1?adding=1&still=1",
      "/agent-add-account/a1?still=1",
      "/agent-sign-in/a1?plan=chatgpt&back=2",
    ]);
    // Its own account signed in again: right over the list, as its "Sign in again", whose Done lands on the list.
    expect(brainFlowHrefs("a1", { at: "again", plan: "claude" }, "m1")).toEqual([
      "/agent-ai/a1?from=m1&still=1",
      "/agent-sign-in/a1?plan=claude&from=m1",
    ]);
    expect(agentAiHref("a1")).toBe("/agent-ai/a1");
    expect(agentAddAccountHref("a1")).toBe("/agent-add-account/a1");
    expect(brainStepHref("a1", { at: "plan", plan: "zen" })).toBe("/agent-sign-in/a1?plan=zen&back=2");
  });

  test("Connect's first page reads the step as any address", () => {
    expect(askOf({ agentId: "a1", plan: "gemini", brain: "1" })).toEqual({ agentId: "a1", plan: "gemini", brain: "1" });
    expect(connectAiStartHref()).toBe("/connect-ai");
    expect(connectAiStartHref({ agentId: "a 1", intent: "api_key", from: "" })).toBe(
      "/connect-ai?agentId=a%201&intent=api_key",
    );
    // One more account for an agent's order keeps the computer it signs in on.
    expect(connectAiStartHref({ plan: "claude", more: "1", machine: "m1" })).toBe(
      "/connect-ai?plan=claude&more=1&machine=m1",
    );
    expect(askOf({ plan: "claude", more: "1", machine: "m1" })).toEqual({ plan: "claude", more: "1", machine: "m1" });
  });
});

describe("Add account", () => {
  const view = { canManageAccounts: true, computer: { machineId: "m1" }, accountsSupported: true } as never;
  test("plans for whoever may change the agent's AI, the key for who also adds the workspace's keys", () => {
    expect(addAccountOffers({ change: true, keys: true, hold: false }, view)).toEqual({
      plans: true,
      keys: true,
      lockedHere: false,
    });
    expect(addAccountOffers({ change: true, keys: false, hold: false }, view)).toMatchObject({
      plans: true,
      keys: false,
    });
    expect(addAccountOffers({ change: false, keys: true, hold: false }, view)).toMatchObject({
      plans: false,
      keys: false,
    });
    // On a billing hold nothing is added.
    expect(addAccountOffers({ change: true, keys: true, hold: true }, view)).toMatchObject({
      plans: false,
      keys: false,
    });
  });

  test("on a computer where only someone else adds accounts, the plans stay listed, dimmed", () => {
    const theirs = (over: Record<string, unknown>) =>
      ({ canManageAccounts: false, computer: { machineId: "m1" }, accountsSupported: true, ...over }) as never;
    const may = { change: true, keys: false, hold: false };
    expect(addAccountOffers(may, theirs({})).lockedHere).toBe(true);
    // No computer, a runner too old for accounts, or nothing loaded yet: not that reason.
    expect(addAccountOffers(may, theirs({ computer: null })).lockedHere).toBe(false);
    expect(addAccountOffers(may, theirs({ accountsSupported: false })).lockedHere).toBe(false);
    expect(addAccountOffers(may, undefined).lockedHere).toBe(false);
    expect(addAccountOffers({ ...may, change: false }, theirs({})).lockedHere).toBe(false);
  });

  test("every plan opens its own sign-in and the key its page, as steps of these screens", () => {
    expect(brainStepHref("a1", { at: "plan", plan: "claude" }, "m1")).toBe(
      "/agent-sign-in/a1?plan=claude&from=m1&back=2",
    );
    expect(brainStepHref("a1", { at: "key" })).toBe("/agent-key/a1?back=2");
    // A row's own sign-in, right over the list: the login signed in again, or one more login of its account.
    expect(agentSignInHref("a1", { plan: "claude", again: "l1" })).toBe("/agent-sign-in/a1?plan=claude&again=l1");
    expect(agentSignInHref("a1", { plan: "claude", email: "a@b.c", from: "m1" })).toBe(
      "/agent-sign-in/a1?plan=claude&email=a%40b.c&from=m1",
    );
    expect(agentKeyHref("a1", { provider: "openai", back: 1 })).toBe("/agent-key/a1?provider=openai");
  });
});

describe("Thinks with", () => {
  test("answerOnce asks once per message, and again after a refusal", async () => {
    const asked: string[] = [];
    let refuse = true;
    const send = (id: string) => {
      asked.push(id);
      return refuse ? Promise.reject(new Error("ai.still_missing")) : Promise.resolve();
    };
    answerOnce("brain-m1", send);
    answerOnce("brain-m1", send);
    expect(asked).toEqual(["brain-m1"]);
    await new Promise((r) => setTimeout(r, 0));
    refuse = false;
    answerOnce("brain-m1", send);
    answerOnce("brain-m1", send);
    await new Promise((r) => setTimeout(r, 0));
    answerOnce("brain-m1", send);
    expect(asked).toEqual(["brain-m1", "brain-m1"]);
  });
});
