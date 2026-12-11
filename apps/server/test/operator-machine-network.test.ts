import { afterAll, beforeAll, expect, test } from "bun:test";
import { EGRESS_ONLY_PROTOCOL } from "@agenteschat/adapters";
import { schema } from "@agenteschat/db";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { createTestServer, type TestServer } from "./harness";

/** The workspaces' own computers whose agents' turns fail for want of a network, for control's fleet pass. */

const TOKEN = "operator-test-token-".padEnd(48, "x");
const MINUTE = 60_000;

let t: TestServer;
let get: (path: string) => Promise<Response>;
const ids: Record<string, string> = {};
const id = (n: number) => `0193eeee-0000-4000-8000-${String(n).padStart(12, "0")}`;

beforeAll(async () => {
  t = await createTestServer({ env: { OPERATOR_API_TOKEN: TOKEN } });
  const app = createOperatorApp({ db: t.db, config: t.config, version: "test", log: createLogger("error") }, TOKEN);
  get = async (path) => app.request(`/api/operator/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const orgs = await t.db
    .insert(schema.organizations)
    .values([{ name: "Cut off" }, { name: "Lent only" }, { name: "Fine" }, { name: "Blip then fine" }])
    .returning({ id: schema.organizations.id });
  const [cut, lent, fine, blip] = orgs.map((o) => o.id);
  if (!cut || !lent || !fine || !blip) throw new Error("no orgs");
  Object.assign(ids, { cut, lent, fine, blip });
  const now = Date.now();
  const machines = await t.db
    .insert(schema.machines)
    .values([
      { orgId: cut, name: "Own", kind: "managed" },
      { orgId: lent, name: "Own", kind: "managed" },
      {
        orgId: lent,
        name: "Laptop",
        kind: "connected",
        protocol: EGRESS_ONLY_PROTOCOL,
        egressShare: true,
        egressOnly: true,
        online: true,
        lastSeenAt: new Date(now),
        paused: true,
      },
      { orgId: fine, name: "Own", kind: "managed" },
      { orgId: blip, name: "Own", kind: "managed" },
      // A person's own computer is never the workspace's: its turns aren't counted here.
      { orgId: cut, name: "Desk", kind: "connected" },
    ])
    .returning({ id: schema.machines.id });
  const [cutOwn, lentOwn, laptop, fineOwn, blipOwn, desk] = machines.map((m) => m.id);
  Object.assign(ids, { cutOwn, lentOwn, laptop, fineOwn, blipOwn, desk });
  // EducUp fork: operators read a sign-in's workspace turns (`turnActivity`), never a personal agent's (ADR 0283).
  const account = (
    n: number,
    orgId: string,
    machineId: string,
    over: { lastFailureCause?: string; lastFailureAt?: Date; lastSuccessAt?: Date | null },
  ) => {
    const turn = { agentId: crypto.randomUUID(), runId: crypto.randomUUID() };
    return {
      id: id(n),
      orgId,
      machineId,
      kind: "claude_code",
      label: "Claude",
      status: "active",
      ...over,
      turnActivity: {
        ...(over.lastSuccessAt ? { workspaceSuccess: { ...turn, at: over.lastSuccessAt.toISOString() } } : {}),
        ...(over.lastFailureAt
          ? { workspaceFailure: { ...turn, at: over.lastFailureAt.toISOString(), cause: over.lastFailureCause } }
          : {}),
      },
    };
  };
  const ago = (minutes: number) => new Date(now - minutes * MINUTE);
  await t.db.insert(schema.machineAccounts).values([
    // Two sign-ins on one computer: the newest success of either counts.
    account(1, cut, cutOwn ?? "", { lastFailureCause: "network", lastFailureAt: ago(2), lastSuccessAt: ago(90) }),
    account(2, cut, cutOwn ?? "", { lastFailureCause: "quota", lastFailureAt: ago(1), lastSuccessAt: ago(60) }),
    account(3, lent, lentOwn ?? "", { lastFailureCause: "network", lastFailureAt: ago(5), lastSuccessAt: null }),
    account(4, fine, fineOwn ?? "", { lastFailureCause: "quota", lastFailureAt: ago(5), lastSuccessAt: ago(90) }),
    // A network failure a later success on another sign-in answered.
    account(5, blip, blipOwn ?? "", { lastFailureCause: "network", lastFailureAt: ago(10), lastSuccessAt: ago(90) }),
    account(6, blip, blipOwn ?? "", { lastSuccessAt: ago(3) }),
    account(7, cut, desk ?? "", { lastFailureCause: "network", lastFailureAt: ago(1) }),
  ]);
});

afterAll(async () => {
  await t?.close();
});

test("lists each workspace's own computer still failing for want of a network, and whose internet it uses", async () => {
  const res = await get("/machine-network?minutes=30");
  expect(res.status).toBe(200);
  const { machines } = (await res.json()) as {
    machines: { machineId: string; orgId: string; lastSuccessAt: string | null; lentOnly: unknown }[];
  };
  const byId = new Map(machines.map((m) => [m.machineId, m]));
  expect([...byId.keys()].sort()).toEqual([ids.cutOwn ?? "", ids.lentOwn ?? ""].sort());
  expect(byId.get(ids.cutOwn ?? "")).toMatchObject({ orgId: ids.cut, lentOnly: null });
  expect(byId.get(ids.cutOwn ?? "")?.lastSuccessAt).not.toBeNull();
  // Lent only, and its one lender paused: no internet, which no restart of the workspace's computer changes.
  expect(byId.get(ids.lentOwn ?? "")).toMatchObject({
    lastSuccessAt: null,
    lentOnly: { lending: false, lenders: [{ machineId: ids.laptop, online: true, paused: true }] },
  });
});

test("a window shorter than the failure leaves it out, and one out of range is refused", async () => {
  const { machines } = (await (await get("/machine-network?minutes=1")).json()) as { machines: unknown[] };
  expect(machines).toEqual([]);
  expect((await get("/machine-network?minutes=0")).status).toBe(400);
  expect((await get("/machine-network?minutes=100000")).status).toBe(400);
});
