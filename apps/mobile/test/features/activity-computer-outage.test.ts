import { expect, test } from "bun:test";
import { computerOutageLine } from "@agenteschat/client/lib/computer-outage";
import { placeOf } from "../../src/features/activity/logic";
import { notification, translator } from "./fixtures";

test("a computer that isn't answering, and back: the phone's row says which, since when, and what waits (ADR 0241)", async () => {
  const t = await translator("pt-BR");
  const since = new Date(2026, 10, 23, 22);
  const at = (minutes: number) => new Date(since.getTime() + minutes * 60_000).toISOString();
  const down = notification({
    id: "n1",
    kind: "computer_down",
    source: { machineId: "m1", label: "Computador do workspace" },
    createdAt: at(10),
    latest: { since: at(0), runs: 3, calls: 7 },
  });
  expect(t("mobile.activity.kind.computer_down", { count: 1 })).toBe("Um computador não está respondendo");
  expect(placeOf(down)).toBe("Computador do workspace");
  expect(computerOutageLine(t, down, "pt-BR")).toBe(
    "Desde 22:00 · Esperando: 3 pedidos a agentes e 7 chamadas de webhook",
  );
  const back = { ...down, kind: "computer_back" as const, createdAt: at(42) };
  expect(t("mobile.activity.kind.computer_back", { count: 1 })).toBe("Um computador voltou");
  expect(computerOutageLine(t, back, "pt-BR")).toBe(
    "Voltou depois de 42 min · Esperaram: 3 pedidos a agentes e 7 chamadas de webhook",
  );
});
