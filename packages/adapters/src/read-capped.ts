/** A 50 MiB attachment as base64, plus the connector's response envelope. */
export const CONNECTOR_RESPONSE_BYTES = 72 * 1024 * 1024;

export interface ResponseBuffer {
  charge(bytes: number): Promise<void>;
  signal?: AbortSignal;
}

/** Reads at most `max` bytes of a response; null when the body is longer (the rest is never read). */
export async function readCapped(res: Response, max: number, buffer?: ResponseBuffer): Promise<Uint8Array | null> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      if (buffer) await buffer.charge(value.byteLength);
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
