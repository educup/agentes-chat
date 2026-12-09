import { CONNECTOR_RESPONSE_BYTES } from "@agenteschat/adapters";
import type { McpSession } from "./mcp";

// Allow for wire bytes, decoded text, parsed objects and the attachment being written at the same time.
const PROCESS_BYTES = 1024 ** 3;
const WAITING_LIMIT = 64;
let reservedBytes = 0;
const waiting: (() => void)[] = [];

/**
 * Reserve room before opening a session. Closing it hands the reservation to the next session in the queue.
 * Callers must close it after using its results, including any attachment downloads and writes.
 */
export async function openMcpSession(open: () => McpSession | Promise<McpSession>): Promise<McpSession> {
  const reservation = 6 * CONNECTOR_RESPONSE_BYTES;
  if (reservedBytes + reservation > PROCESS_BYTES) {
    if (waiting.length >= WAITING_LIMIT) throw new Error("The server is busy reading connected apps. Try again.");
    await new Promise<void>((resume) => waiting.push(resume));
  } else {
    reservedBytes += reservation;
  }
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else reservedBytes -= reservation;
  };
  try {
    const session = await open();
    let closing: Promise<void> | undefined;
    return {
      ...session,
      close: () =>
        (closing ??= Promise.resolve()
          .then(() => session.close())
          .finally(release)),
    };
  } catch (error) {
    release();
    throw error;
  }
}
