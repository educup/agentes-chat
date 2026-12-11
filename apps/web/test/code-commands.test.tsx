import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { applyChannelEvent, type CodeCommand, emptyStreams, runsInChannel } from "@agenteschat/client";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { cleanup } from "@testing-library/react";
import { type CommandLine, CommandsLog, mergeCommands } from "@/components/code/CodeCommands";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, screen } from "./render";

/**
 * The overview's Commands (ADR 0215 §4): the agent's commands as a terminal reads, live from the chat's events and
 * kept from its runs' steps, each with what it printed and how it went.
 */

afterEach(() => cleanup());

const line = (over: Partial<CommandLine> & Pick<CommandLine, "id" | "command">): CommandLine => ({
  threadId: null,
  running: false,
  failed: false,
  output: "",
  ...over,
});

const kept = (over: Partial<CodeCommand> & Pick<CodeCommand, "id" | "command">): CodeCommand => ({
  runId: "r1",
  threadId: null,
  ok: true,
  at: "2026-12-08T10:00:00Z",
  ...over,
});

async function show(lines: CommandLine[], conversationOf: (threadId: string | null) => string | null = () => null) {
  const view = await renderPage(<CommandsLog lines={lines} agentName="Ada" conversationOf={conversationOf} />, {
    api: createFakeApi(seedState()),
    org: true,
  });
  return view.services.i18n.t;
}

const items = () =>
  [...document.querySelectorAll(".code-cmds__item")].map((li) => ({
    state: (li as HTMLElement).dataset.state,
    command: li.querySelector(".code-cmds__cmd")?.textContent,
    status: li.querySelector(".code-cmds__state")?.textContent,
    output: li.querySelector(".code-cmds__out")?.textContent ?? null,
  }));

describe("the log", () => {
  test("each command as its prompt line, what it printed in plain text, and how it went", async () => {
    const t = await show([
      line({
        id: "a",
        command: "bun test",
        failed: true,
        exit: 1,
        passed: 3,
        failedTests: 1,
        ms: 2000,
        output: "ok\n",
      }),
      line({ id: "b", command: "git status", ms: 400, output: "\u001b[32mclean\u001b[0m\n" }),
      line({ id: "c", command: "bun run build", running: true, since: Date.now() - 5000, output: "50%\r75%\rdone\n" }),
    ]);
    expect(items()).toEqual([
      {
        state: "fail",
        command: "bun test",
        status: [
          t("codeSessions.commands.passed", { count: 3 }),
          t("codeSessions.commands.failedTests", { count: 1 }),
          t("codeSessions.commands.exit", { code: 1 }),
          t("chat.work.seconds", { n: 2 }),
        ].join(" · "),
        output: "ok",
      },
      { state: "ok", command: "git status", status: t("chat.work.seconds", { n: 1 }), output: "clean" },
      {
        state: "run",
        command: "bun run build",
        status: t("codeSessions.commands.running", { time: t("chat.work.seconds", { n: 5 }) }),
        output: "done",
      },
    ]);
    // A live log, read as one, with the spinner while one runs.
    const log = screen().getByRole("log", {
      name: t("codeSessions.commands.label", agentGrammar("Ada")),
    });
    expect(log.getAttribute("aria-live")).toBe("polite");
    expect(screen().getByRole("img", { name: t("codeSessions.commands.runningLabel") })).toBeTruthy();
  });

  test("which conversation ran it, when the session has more than one; and a word for none yet", async () => {
    await show([line({ id: "a", command: "ls", threadId: "m2" })], (id) => (id === "m2" ? "Colors" : null));
    expect(document.querySelector(".code-cmds__where")?.textContent).toBe("Colors");
    cleanup();
    const t = await show([]);
    expect(screen().getByText(t("codeSessions.commands.empty", agentGrammar("Ada")))).toBeTruthy();
  });
});

describe("kept and live", () => {
  test("the kept ones first; one heard live shows until kept, and the longer output wins", () => {
    const heard = new Map<string, CommandLine>([
      ["a", line({ id: "a", command: "bun test", output: "all of it, longer than the start" })],
      ["b", line({ id: "b", command: "git diff", running: true })],
    ]);
    const merged = mergeCommands([kept({ id: "a", command: "bun test", output: "all of" })], heard);
    expect(merged.map((l) => [l.id, l.running, l.output])).toEqual([
      ["a", false, "all of it, longer than the start"],
      ["b", true, ""],
    ]);
    // Kept now: no longer held as heard.
    expect([...heard.keys()]).toEqual(["b"]);
  });

  test("a command's output by its call: its own line, never the run's other calls", () => {
    const base = { channelId: "c", threadId: "t", agentId: "ada", runId: "r" };
    let s = applyChannelEvent(emptyStreams, { type: "agent.run", ...base, status: "running" } as never);
    s = applyChannelEvent(s, {
      type: "agent.step",
      ...base,
      tool: "Bash",
      toolUseId: "s1",
      cli: { verb: "run", target: "bun test" },
    } as never);
    s = applyChannelEvent(s, {
      type: "agent.step",
      ...base,
      tool: "Bash",
      toolUseId: "s2",
      cli: { verb: "run", target: "git status" },
    } as never);
    s = applyChannelEvent(s, {
      type: "agent.tool.output",
      ...base,
      toolUseId: "s1",
      stream: "stdout",
      text: "3 pass\n",
    });
    const work = runsInChannel(s, "c")[0]?.work ?? [];
    expect(work.map((w) => (w.kind === "call" ? [w.id, w.output.map((o) => o.text).join("")] : null))).toEqual([
      ["s1", "3 pass\n"],
      ["s2", ""],
    ]);
  });
});
