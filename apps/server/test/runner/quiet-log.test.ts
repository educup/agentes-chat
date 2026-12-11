import { expect, test } from "bun:test";
import type { MachineRequest } from "@agenteschat/adapters";
import { describeJob } from "../../runner/daemon";
import { describeRequest, failureLine } from "../../runner/handlers";

// ADR 0283, fifteenth round: a personal agent's request (`agent.quiet`) leaves the computer's own log its op alone.
test("a quiet request's log line names its op, never the path, the command or the app the run chose", () => {
  const agent = { id: "a", handle: "dot" };
  const read = { op: "read", path: "notes/saldo-4210.md" } as unknown as MachineRequest;
  const logs = {
    op: "phone.logs",
    platform: "android",
    serial: "X1",
    app: "com.bank.private",
  } as unknown as MachineRequest;
  expect(describeRequest({ ...read, agent } as MachineRequest)).toContain("saldo-4210");
  for (const req of [read, logs]) {
    const line = describeRequest({ ...req, agent: { ...agent, quiet: true } } as MachineRequest);
    expect(line).toBe(`[dot] ${(req as { op: string }).op}`);
  }
});

test("a quiet request's failure logs its op and code, never the error's words (ADR 0283, sixteenth round)", () => {
  const req = {
    op: "read",
    path: "notes/saldo-4210.md",
    agent: { id: "a", handle: "dot", quiet: true },
  } as unknown as MachineRequest;
  const error = { code: "internal", message: "ENOENT notes/saldo-4210.md" };
  expect(failureLine(req, error, false)).toBe("read failed (internal)");
  expect(failureLine({ ...req, agent: { id: "a", handle: "dot" } } as MachineRequest, error, false)).toContain(
    "saldo-4210",
  );
});

test("a quiet request leaves no activity row on the computer's app (ADR 0283, seventeenth round)", () => {
  const read = {
    op: "read",
    path: "notes/saldo-4210.md",
    agent: { id: "a", handle: "dot" },
  } as unknown as MachineRequest;
  expect(describeJob(read)).not.toBeNull();
  expect(describeJob({ ...read, agent: { id: "a", handle: "dot", quiet: true } } as MachineRequest)).toBeNull();
});
