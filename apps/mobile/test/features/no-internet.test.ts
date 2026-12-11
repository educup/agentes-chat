import { expect, test } from "bun:test";
import { noInternetAgents } from "@agenteschat/client/lib/outages";
import { receiptLine } from "../../src/features/chat/agent-receipts";
import { rowWordsOf } from "../../src/features/chat/row-text";
import { notificationHref } from "../../src/features/links/logic";
import { message, notification, translator } from "./fixtures";

/** An agent with no internet on the phone, as on the web (ADR 0237, amendment 2026-12-10). */

const line = (cause: string, extra: Record<string, unknown> = {}) =>
  message({
    id: "m-cut",
    author: { type: "agent", id: "ada" },
    body: "…",
    meta: {
      bodyCode: "no_internet",
      bodyParams: { computer: "MacBook Air da Ana" },
      noInternet: { cause, key: `${cause}:k`, computerId: "m-ana", agentId: "ada", ...extra },
    },
  });

test("the line in the reader's words, one for both lent causes, never the raw error", async () => {
  const t = await translator("pt-BR");
  for (const cause of ["lent_offline", "lent_stalled"])
    expect(rowWordsOf(line(cause), t, "pt-BR", true).said).toBe(
      "Estou sem internet. Uso só a internet de MacBook Air da Ana, e ele não está compartilhando agora. Respondo quando ela voltar, ou na hora se eu voltar à conexão de sempre.",
    );
  const en = await translator("en");
  expect(rowWordsOf(line("ours"), en, "en", true).said).toBe(
    "My connection dropped and is reconnecting by itself. I'll answer as soon as it's back.",
  );
});

test("the receipt says no internet or reconnecting, in its quiet tone", () => {
  for (const phase of ["offline", "reconnecting"] as const) {
    const l = receiptLine({ routed: true, agents: [["ada", phase]] });
    expect(l?.words?.key).toBe(`receipts.${phase}`);
    expect(l?.alert).toBe(false);
  }
});

test("presence reads the computers with no internet, never as outages", () => {
  const cut = noInternetAgents({ noInternet: [{ machineId: "m-ana", cause: "lent_offline", agentIds: ["ada"] }] });
  expect(cut.get("ada")).toBe("offline");
});

test("the inbox item opens the computer cut off", () => {
  const n = notification({
    id: "n1",
    kind: "agents_no_internet",
    source: { machineId: "00000000-0000-4000-8000-0000000009d1", label: "MacBook Air da Ana" },
    latest: { reason: "lent_offline" },
  });
  expect(notificationHref(n)).toBe("/settings/devices/00000000-0000-4000-8000-0000000009d1");
});
