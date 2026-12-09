import { CONNECTOR_RESPONSE_BYTES, type ResponseBuffer } from "@agenteschat/adapters";

// Allow six copies of JSON/SSE wire bytes and two copies of one directly downloaded attachment.
const PROCESS_BYTES = 1200 * 1024 ** 2;
const JSON_COPIES = 6;
const FINISH_BYTES = JSON_COPIES * CONNECTOR_RESPONSE_BYTES + 2 * 50 * 1024 ** 2;
const WAITING_LIMIT = 64;
const WORKSPACE_WAITING_LIMIT = 16;
const QUEUE_MS = 30_000;

export class McpResponseBusy extends Error {
  readonly code = "mcp.response_busy";
  readonly retryable = true;
  constructor(message = "Timed out waiting for connector response memory.") {
    super(message);
    this.name = "McpResponseBusy";
  }
}

interface Owner {
  workspace: Workspace;
  held: number;
}

interface Workspace {
  used: number;
  roots: number;
  queued: number;
  owners: Set<Owner>;
}

interface Waiter {
  owner: Owner;
  bytes: number;
  signal: AbortSignal;
  grant(): void;
}

export interface McpResponseBuffer extends ResponseBuffer {
  signal: AbortSignal;
  abort(error: Error): void;
  fork(copies: number): McpResponseBuffer;
  close(): void;
}

/** Charge actual bytes as they arrive. Leave enough room for the oldest buffered response to finish. */
export function createMcpResponseBudget(capacity = PROCESS_BYTES, queueMs = QUEUE_MS, maxResponseBytes = FINISH_BYTES) {
  const share = capacity / 2;
  const finish = Math.min(share, maxResponseBytes);
  const workspaces = new Map<string, Workspace>();
  const owners = new Set<Owner>();
  const waiting = new Set<Waiter>();
  let used = 0;

  const oldest = (active: Set<Owner>) => active.values().next().value;
  const reserve = (active: Set<Owner>, owner: Owner) => {
    const first = oldest(active);
    return first && first !== owner ? finish - first.held : 0;
  };
  const fitsWorkspace = (owner: Owner, bytes: number) =>
    owner.held + bytes <= finish && owner.workspace.used + bytes + reserve(owner.workspace.owners, owner) <= share;
  const fitsProcess = (owner: Owner, bytes: number) => used + bytes + reserve(owners, owner) <= capacity;

  function drain(offered?: Waiter) {
    const blocked = new Set<Workspace>();
    let processBlocked = false;

    function admit(waiter: Waiter) {
      const { owner, bytes, signal } = waiter;
      if (signal.aborted) return false;
      const group = owner.workspace;
      // Only the oldest active response can pass its workspace queue, using the space already reserved for it.
      if (blocked.has(group) && owner !== oldest(group.owners)) return false;
      if (!fitsWorkspace(owner, bytes)) {
        blocked.add(group);
        return false;
      }
      // If an earlier workspace head fits its own share, leave global bytes for it as they are released.
      if ((processBlocked && owner !== oldest(owners)) || !fitsProcess(owner, bytes)) {
        processBlocked = true;
        blocked.add(group);
        return false;
      }
      waiter.grant();
      return true;
    }

    for (const waiter of waiting) admit(waiter);
    return offered ? admit(offered) : false;
  }

  return {
    open(workspace: string | undefined, parent?: AbortSignal, copies = JSON_COPIES): McpResponseBuffer {
      // Probes without a known workspace share one allowance.
      const key = workspace ?? "";
      const group = workspaces.get(key) ?? { used: 0, roots: 0, queued: 0, owners: new Set<Owner>() };
      workspaces.set(key, group);
      group.roots++;
      const owner: Owner = { workspace: group, held: 0 };
      return scope(parent, copies, true);

      function scope(parent: AbortSignal | undefined, copies: number, isRoot = false): McpResponseBuffer {
        const controller = new AbortController();
        const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
        let held = 0;
        let closed = false;
        const take = (bytes: number) => {
          owners.add(owner);
          group.owners.add(owner);
          used += bytes;
          group.used += bytes;
          owner.held += bytes;
          held += bytes;
        };
        return {
          signal,
          abort: (error) => controller.abort(error),
          fork: (copies) => scope(signal, copies),
          async charge(wireBytes) {
            signal.throwIfAborted();
            if (wireBytes === 0) return;
            const bytes = wireBytes * copies;
            if (owner.held + bytes > finish) {
              const error = new McpResponseBusy("The connector response exceeds its memory allowance.");
              controller.abort(error);
              throw error;
            }
            if (waiting.size === 0 && fitsWorkspace(owner, bytes) && fitsProcess(owner, bytes)) {
              take(bytes);
              return;
            }
            // Offer this chunk after queued work. Only take a queue slot if it actually needs to wait.
            if (drain({ owner, bytes, signal, grant: () => take(bytes) })) return;
            if (waiting.size >= WAITING_LIMIT || group.queued >= WORKSPACE_WAITING_LIMIT) {
              const error = new McpResponseBusy("Connector response memory is busy.");
              controller.abort(error);
              throw error;
            }
            await new Promise<void>((resolve, reject) => {
              const done = () => {
                waiting.delete(waiter);
                group.queued--;
                clearTimeout(timer);
                signal.removeEventListener("abort", aborted);
              };
              const aborted = () => {
                done();
                reject(signal.reason);
                drain();
              };
              const waiter: Waiter = {
                owner,
                bytes,
                signal,
                grant() {
                  done();
                  take(bytes);
                  resolve();
                },
              };
              const timer = setTimeout(() => controller.abort(new McpResponseBusy()), queueMs);
              waiting.add(waiter);
              group.queued++;
              signal.addEventListener("abort", aborted, { once: true });
            });
          },
          close() {
            if (closed) return;
            closed = true;
            controller.abort();
            used -= held;
            group.used -= held;
            owner.held -= held;
            held = 0;
            // Keep the owner's place while its response is still being handled, even between attachment downloads.
            if (!owner.held) {
              owners.delete(owner);
              group.owners.delete(owner);
            }
            drain();
            if (isRoot) group.roots--;
            if (!group.roots && !group.used && !group.queued) workspaces.delete(key);
          },
        };
      }
    },
  };
}

export const mcpResponseBudget = createMcpResponseBudget();
