import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";

/**
 * The built catalog as the one body the picture site stores: a JSON list of its files, `{"<path>": [offset, length]}`,
 * then each file gzipped on its own, at its offset after the list. The site sends any file as that range of bytes.
 */
export function packCatalog(dir: string) {
  const files: Record<string, [offset: number, length: number]> = {};
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const bytes = gzipSync(readFileSync(file));
    files[relative(dir, file)] = [at, bytes.length];
    at += bytes.length;
    parts.push(bytes);
  }
  const list = Buffer.from(JSON.stringify(files));
  const body = Buffer.concat([list, ...parts]);
  return { body, list: list.length, sha256: createHash("sha256").update(body).digest("hex") };
}
