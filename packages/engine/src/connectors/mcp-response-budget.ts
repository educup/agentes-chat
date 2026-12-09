import type { ResponseBuffer } from "@agenteschat/adapters";

// Allow six copies of JSON/SSE wire bytes, and two copies of a directly downloaded file.
const PROCESS_BYTES = 1200 * 1024 ** 2;
const WAITING_LIMIT = 64;
const QUEUE_MS = 30_000;

export class McpResponseBusy extends Error {
  readonly retryable = true;
  readonly code = "mcp.response_busy";
  constructor(message = "Timed out waiting for connector response memory. Try again.") {
    super(message);
    this.name = "McpResponseBusy";
  }
}

interface Waiter {
  workspace: string;
  bytes: number;
  grant(): void;
}

export interface McpResponseBuffer extends ResponseBuffer {
  signal: AbortSignal;
  close(): void;
}

/** Bytes are charged before they enter a parser or an attachment buffer, with one limit per workspace. */
export function createMcpResponseBudget(capacity = PROCESS_BYTES, queueMs = QUEUE_MS) {
  const byWorkspace = new Map<string, number>();
  const waiting = new Set<Waiter>();
  let used = 0;
  const workspaceBytes = (workspace: string) => byWorkspace.get(workspace) ?? 0;
  const fits = (workspace: string, bytes: number) =>
    used + bytes <= capacity && workspaceBytes(workspace) + bytes <= capacity / 2;

  function release(workspace: string, bytes: number) {
    used -= bytes;
    const remaining = workspaceBytes(workspace) - bytes;
    if (remaining) byWorkspace.set(workspace, remaining);
    else byWorkspace.delete(workspace);
    // Keep arrival order among requests that fit. A full workspace cannot block another one's queue.
    for (const waiter of waiting) if (fits(waiter.workspace, waiter.bytes)) waiter.grant();
  }

  return {
    open(workspace: string | undefined, parent?: AbortSignal, copies = 6): McpResponseBuffer {
      // Probes without a known workspace share one allowance.
      const key = workspace ?? "";
      const controller = new AbortController();
      const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
      let held = 0;
      const take = (bytes: number) => {
        used += bytes;
        held += bytes;
        byWorkspace.set(key, workspaceBytes(key) + bytes);
      };
      return {
        signal,
        async charge(wireBytes) {
          signal.throwIfAborted();
          if (wireBytes === 0) return;
          const bytes = wireBytes * copies;
          if (fits(key, bytes)) {
            take(bytes);
            return;
          }
          if (bytes > capacity / 2 || waiting.size >= WAITING_LIMIT) {
            const error = new McpResponseBusy("Connector response memory is busy. Try again.");
            controller.abort(error);
            throw error;
          }
          await new Promise<void>((resolve, reject) => {
            const done = () => {
              waiting.delete(waiter);
              clearTimeout(timer);
              signal.removeEventListener("abort", aborted);
            };
            const aborted = () => {
              done();
              reject(signal.reason);
            };
            const waiter: Waiter = {
              workspace: key,
              bytes,
              grant() {
                done();
                take(bytes);
                resolve();
              },
            };
            const timer = setTimeout(() => controller.abort(new McpResponseBusy()), queueMs);
            waiting.add(waiter);
            signal.addEventListener("abort", aborted, { once: true });
          });
        },
        close() {
          controller.abort();
          const bytes = held;
          held = 0;
          if (bytes) release(key, bytes);
        },
      };
    },
  };
}

export const mcpResponseBudget = createMcpResponseBudget();
