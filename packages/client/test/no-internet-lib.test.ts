import { describe, expect, test } from "bun:test";
import { en, ptBR } from "@agenteschat/i18n";
import type { TFunction } from "i18next";
import type { AppNotification, MachineOutages } from "../src/api/types";
import { noInternetText, usualConnectionRight } from "../src/lib/machines";
import { isServerLine, noInternetBack, noInternetOf, serverBody } from "../src/lib/message-body";
import { openTarget, workspaceHeadline } from "../src/lib/notifications";
import { noInternetAgents, outageOf, waitingAgents } from "../src/lib/outages";
import { applyReceiptEvent, receiptView } from "../src/realtime/receipts";

const t = ((key: string | string[], o?: Record<string, unknown>) =>
  `${Array.isArray(key) ? key[0] : key}${o?.computer ? ` ${o.computer}` : ""}${o?.time ? ` ${o.time}` : ""}`) as unknown as TFunction;

const line = (cause: string, extra: Record<string, unknown> = {}) => ({
  bodyCode: "no_internet",
  bodyParams: { computer: "Ana's laptop" },
  noInternet: { cause, key: `${cause}:m:2026-12-10T12:00:00.000Z`, computerId: "m", agentId: "a", ...extra },
});

describe("no internet (agentsReach)", () => {
  test("one line for both lent causes, its own for ours and for the computer's", () => {
    expect(serverBody(t, "…", line("lent_offline"))).toBe("chat.body.no_internet_lent Ana's laptop");
    expect(serverBody(t, "…", line("lent_stalled"))).toBe("chat.body.no_internet_lent Ana's laptop");
    expect(serverBody(t, "…", line("ours"))).toBe("chat.body.no_internet_ours Ana's laptop");
    expect(serverBody(t, "…", line("own"))).toBe("chat.body.no_internet_own Ana's laptop");
    expect(serverBody(t, "…", { bodyCode: "no_internet_gave_up" })).toBe("chat.body.no_internet_gave_up");
  });

  test("an ended line keeps its words and gets its footer", () => {
    const ended = noInternetOf(line("own", { backAt: "2026-12-10T15:17:00.000Z" }));
    expect(ended).toMatchObject({ cause: "own", computerId: "m", backAt: "2026-12-10T15:17:00.000Z" });
    expect(noInternetBack(t, ended ?? { backAt: null }, "en")).toStartWith("chat.noInternet.back ");
    expect(noInternetBack(t, noInternetOf(line("own")) ?? { backAt: null }, "en")).toBeNull();
    expect(noInternetOf({ bodyCode: "brain_unavailable", noInternet: { cause: "own", key: "k" } })).toBeNull();
    expect(noInternetOf(line("elsewhere"))).toBeNull();
  });

  test("every line the server writes is marked Automatic, nothing the agent's AI wrote", () => {
    expect(isServerLine(line("own"))).toBe(true);
    expect(isServerLine({ bodyCode: "provider_unavailable" })).toBe(true);
    expect(isServerLine({})).toBe(false);
    expect(isServerLine(undefined)).toBe(false);
  });

  test("its words: no raw error, no provider's company, no support, no semicolon, in both base languages", () => {
    for (const strings of [en, ptBR]) {
      const body = (strings as unknown as { chat: { body: Record<string, string> } }).chat.body;
      for (const key of ["no_internet_lent", "no_internet_ours", "no_internet_own", "no_internet_gave_up"]) {
        expect(body[key]).toBeString();
        expect(body[key]).not.toMatch(/;|Anthropic|Claude|EAI_AGAIN|support|suporte/i);
      }
    }
  });

  test("a cut-off computer is never an outage: presence reads it, the banner and the waiting card don't", () => {
    const data: MachineOutages = {
      outages: [],
      targets: [],
      noInternet: [
        { machineId: "lender", cause: "lent_stalled", agentIds: ["a", "b"] },
        { machineId: "box", cause: "ours", agentIds: ["c"] },
      ],
    };
    expect([...noInternetAgents(data)]).toEqual([
      ["a", "offline"],
      ["b", "offline"],
      ["c", "reconnecting"],
    ]);
    expect(waitingAgents(data).size).toBe(0);
    expect(outageOf(data, "a")).toBeUndefined();
    expect(noInternetAgents(undefined).size).toBe(0);
  });

  test("the receipt says no internet or reconnecting, never the AI not answering", () => {
    const routed = applyReceiptEvent({}, {
      type: "message.routed",
      channelId: "c",
      messageId: "m1",
      seenBy: ["a"],
      pickedBy: ["a"],
      runs: [{ agentId: "a", runId: "r" }],
    } as never);
    const at = (computer: "offline" | "reconnecting") =>
      receiptView(
        applyReceiptEvent(routed, {
          type: "agent.run",
          channelId: "c",
          threadId: "m1",
          runId: "r",
          agentId: "a",
          status: "waiting_input",
          computer,
        } as never).m1,
      ).status?.kind;
    expect(at("offline")).toBe("offline");
    expect(at("reconnecting")).toBe("reconnecting");
  });

  test("the computer pages: the workspace's says reconnecting, a person's says it has no internet", () => {
    expect(noInternetText(t, { kind: "managed", noInternet: "ours" })).toBe("machines.egress.waiting");
    expect(noInternetText(t, { kind: "connected", noInternet: "own" })).toBe("machines.egress.own");
    expect(noInternetText(t, { kind: "host", noInternet: "own" })).toBe("machines.egress.own");
    expect(noInternetText(t, { kind: "connected", noInternet: null })).toBeNull();
  });

  test("the usual connection: its owner and admins may, only its owner gets Undo", () => {
    expect(usualConnectionRight({ userId: "ana" }, "ana", false)).toEqual({ may: true, undo: true });
    expect(usualConnectionRight({ userId: "ana" }, "sam", true)).toEqual({ may: true, undo: false });
    expect(usualConnectionRight({ userId: "ana" }, "bob", false)).toEqual({ may: false, undo: false });
    expect(usualConnectionRight(null, "bob", false)).toEqual({ may: false, undo: false });
  });

  test("the inbox item says why by cause and opens the computer cut off", () => {
    const n = (reason: string) =>
      ({
        id: "n",
        kind: "agents_no_internet",
        waiting: false,
        actors: [],
        count: 1,
        source: { machineId: "m", label: "Ana's laptop" },
        latest: { title: "Ana's laptop", reason },
        readAt: null,
        doneAt: null,
        snoozedUntil: null,
        createdAt: "",
        updatedAt: "",
      }) as unknown as AppNotification;
    expect(workspaceHeadline(n("lent_offline"))).toBe("machines.noInternetNotice.lent_offline");
    expect(workspaceHeadline(n("lent_stalled"))).toBe("machines.noInternetNotice.lent_stalled");
    expect(workspaceHeadline(n("own"))).toBe("machines.noInternetNotice.own");
    expect(openTarget(n("own"))).toMatchObject({ params: { machineId: "m" } });
  });
});
