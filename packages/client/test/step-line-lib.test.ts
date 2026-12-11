import { expect, test } from "bun:test";
import { ptBR } from "@agenteschat/i18n";
import i18next from "i18next";
import { applyChannelEvent, emptyStreams } from "../src/index";
import { BAR_APP_HOLD_MS, barApp, barStep, STEP_WORDS_AFTER_MS } from "../src/lib/work";

const i18n = i18next.createInstance();
await i18n.init({ lng: "pt-BR", resources: { "pt-BR": { translation: ptBR } }, interpolation: { escapeValue: false } });
const t = i18n.t;

type Ev = Parameters<typeof applyChannelEvent>[1];
const base = { channelId: "c1", threadId: "m1", runId: "r1", agentId: "ada" };
const at = 1_000_000;

/** The bar's step for run r1 after these events, `ms` into its turn. */
function stepAfter(events: Record<string, unknown>[], ms: number) {
  let s = applyChannelEvent(emptyStreams, { type: "agent.thinking", ...base } as Ev, at);
  for (const e of events) s = applyChannelEvent(s, e as Ev, at);
  const run = s.runs.r1;
  if (!run) throw new Error("no run");
  // The turn's work began at `at`: what the bar counts from (`workingSince`), and where the row sits.
  return barStep(t, { ...run, startedAt: at, workingSince: at }, "pt-BR", at + ms);
}

const call = (toolUseId: string, tool: string, said?: string) => ({
  type: "agent.tool",
  ...base,
  tool,
  toolUseId,
  ...(said ? { said } : {}),
});
const ended = (toolUseId: string) => ({ type: "agent.tool", ...base, tool: null, toolUseId });

test("its own words for the call show quoted, only once the turn has gone on for a while", () => {
  const events = [call("b1", "browser_open", "Vou abrir o Play Console")];
  expect(stepAfter(events, 1000)).toBe("usando o navegador…");
  // A second and a half in: soon enough to tell what it does while the reply still feels quick.
  expect(stepAfter(events, 1500)).toBe("“Vou abrir o Play Console”");
  expect(stepAfter(events, STEP_WORDS_AFTER_MS)).toBe("“Vou abrir o Play Console”");
  // Still what it is on after the call ended, while it thinks about what it found.
  expect(stepAfter([...events, ended("b1")], STEP_WORDS_AFTER_MS)).toBe("“Vou abrir o Play Console”");
});

test("a new call without words of its own replaces them with its verb", () => {
  expect(
    stepAfter(
      [call("b1", "browser_open", "Vou abrir o Play Console"), ended("b1"), call("b2", "search_context")],
      9000,
    ),
  ).toBe("buscando no histórico…");
});

test("a computer brain's own call, which no agent.tool told, says what it did until the next one", () => {
  const read = { type: "agent.step", ...base, tool: "Read" };
  expect(stepAfter([read], 9000)).toBe("mexendo nos arquivos do PC…");
  expect(stepAfter([{ ...read, tool: "Bash", said: "Vou rodar os testes" }], 9000)).toBe("“Vou rodar os testes”");
  expect(stepAfter([read], 1000)).toBe("pensando…");
  expect(stepAfter([{ ...read, tool: "run_terminal_command" }], 9000)).toBe("rodando um comando…");
});

test("the computer's permission check keeps the command it lets through as the step, for as long as it runs", () => {
  const read = { type: "agent.step", ...base, tool: "Read" };
  const check = [call("p1", "permission_prompt"), ended("p1")];
  expect(stepAfter([read, ...check], 9000)).toBe("mexendo nos arquivos do PC…");
  expect(stepAfter([{ ...read, tool: "Bash", said: "Vou rodar os testes" }, ...check], 9000)).toBe(
    "“Vou rodar os testes”",
  );
  // A check with words of its own, or one no call came before, is the step as before.
  expect(stepAfter([read, call("p1", "permission_prompt", "Vou conferir o deploy"), ended("p1")], 9000)).toBe(
    "“Vou conferir o deploy”",
  );
});

test("a call waiting on a person says so before any words", () => {
  const held = { type: "agent.tool", ...base, tool: null, toolUseId: "q1", held: true };
  expect(stepAfter([call("q1", "ask_user", "Vou perguntar"), held], 9000)).toBe("esperando aprovação…");
});

test("a long step before the model has the turn says what it is, then gives the line back", () => {
  const code = { type: "agent.phase", ...base, phase: "code" };
  const over = { type: "agent.phase", ...base, phase: null };
  expect(stepAfter([code], 3000)).toBe("atualizando o código…");
  // Ahead of what it is about to do: the wait is on its checkouts right now.
  expect(stepAfter([{ type: "agent.intent", ...base, text: "Procurando o e-mail" }, code], 3000)).toBe(
    "atualizando o código…",
  );
  expect(stepAfter([code, over], 3000)).toBe("pensando…");
  // A call running says itself, and a phase this app doesn't know changes nothing.
  expect(stepAfter([code, call("b1", "search_context")], 3000)).toBe("buscando no histórico…");
  expect(stepAfter([{ ...code, phase: "warming" }], 3000)).toBe("pensando…");
});

test("a call means the update is over, even when its end never arrived", () => {
  const code = { type: "agent.phase", ...base, phase: "code" };
  expect(stepAfter([code, call("b1", "search_context"), ended("b1")], 1000)).toBe("pensando…");
});

test("the agent waiting inside its turn for its checkouts' update reads as the same line", () => {
  // The bridge names our tool with its server's prefix; the line is the same either way.
  expect(stepAfter([call("w1", "wait_for_code")], 1000)).toBe("atualizando o código…");
  expect(stepAfter([call("w1", "mcp__agentes__wait_for_code")], 1000)).toBe("atualizando o código…");
});

/** Run r1 after these events. */
function runAfter(events: Record<string, unknown>[]) {
  let s = applyChannelEvent(emptyStreams, { type: "agent.thinking", ...base } as Ev, at);
  for (const e of events) s = applyChannelEvent(s, e as Ev, at);
  const run = s.runs.r1;
  if (!run) throw new Error("no run");
  return run;
}

test("the app it is in now, the mark on its face: the latest call to an app, held a moment past its end", () => {
  const github = { ...call("g1", "github_list_issues"), connector: "GitHub", service: "github" };
  const now = Date.now();
  // While the call runs: the app by name and the service for its logo.
  const running = barApp(runAfter([github]), now);
  expect(running?.app).toBe("GitHub");
  expect(running?.service).toBe("github");
  // Ended, it stays through a burst of calls, then goes.
  const ended = runAfter([github, { ...call("g1", "github_list_issues"), tool: null }]);
  const last = ended.work?.at(-1);
  const end = last?.kind === "call" ? (last.since ?? 0) + (last.ms ?? 0) : 0;
  expect(barApp(ended, end + 1000)?.app).toBe("GitHub");
  expect(barApp(ended, end + BAR_APP_HOLD_MS + 1)).toBeNull();
  // A call that failed shows no app.
  expect(barApp(runAfter([github, { ...call("g1", "github_list_issues"), tool: null, failed: true }]), now)).toBeNull();
  // Writing (running, no call at work): none, the words are its own.
  expect(barApp({ ...ended, status: "running" }, end + 1000)).toBeNull();
  // Thinking about what it found, before its first call: none.
  expect(barApp(runAfter([]), now)).toBeNull();
});
