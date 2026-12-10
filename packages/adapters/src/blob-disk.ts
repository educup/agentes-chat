import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import type { BlobStore } from "./blob";

/** A write still under way (or cut short) beside the file it becomes: never an object, never listed. */
const PART = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

/**
 * Writes `data` at `path` whole or not at all: into a file of its own beside it, flushed to the disk, then renamed over
 * it (atomic in one folder), the folder flushed too. A write cut short leaves the file there as it was, and its
 * `.part`, which nothing reads or lists (a folder's `deletePrefix` takes it).
 */
async function writeWhole(path: string, data: Uint8Array | string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const part = `${path}.${randomUUID()}.part`;
  try {
    const file = await open(part, "w", 0o600);
    try {
      await file.writeFile(data, { signal });
      signal?.throwIfAborted();
      await file.sync();
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
  // The rename itself on the disk: where a folder can't be opened for it (Windows), the rename stands as is.
  const folder = await open(dirname(path), "r").catch(() => null);
  if (folder)
    await folder
      .sync()
      .catch(() => undefined)
      .finally(() => folder.close());
}

/**
 * Platform storage in a folder on this server's disk (`FILES_DIR`), for a
 * self-hosted server without a bucket. Each object is the file at its key,
 * with its content type in a `.type` file beside it (no stored key ends in
 * `.type`). Each of the two is written whole or not at all (`writeWhole`): a
 * write cut short never leaves part of a file where an object was, even one
 * written again over itself. Cut short between the two, a new object has one of
 * them: `get` finds nothing there, and `list` still names the key, so a clean
 * that deletes what no row names takes it too. Can't sign URLs: downloads are
 * streamed by the server after its checks.
 */
export function createDiskBlobStore(root: string): BlobStore {
  const base = resolve(root);
  // Parts of some keys come from people (skill file paths): no key reaches outside the folder.
  const pathOf = (key: string) => {
    const path = resolve(base, key);
    if (!path.startsWith(`${base}${sep}`)) throw new Error(`blob key outside the files folder: ${key}`);
    return path;
  };
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "");
  return {
    kind: "disk",
    async put(key, body, { contentType, signal }) {
      signal?.throwIfAborted();
      const path = pathOf(key);
      // Readable by the server's user alone: other accounts on the host never see uploads.
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeWhole(path, body, signal);
      await writeWhole(`${path}.type`, contentType, signal);
    },
    async get(key) {
      const path = pathOf(key);
      try {
        const [body, contentType] = await Promise.all([readFile(path), readFile(`${path}.type`, "utf8")]);
        return { body: new Uint8Array(body), contentType };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async stream(key, range) {
      const file = Bun.file(pathOf(key));
      if (!(await file.exists())) return null;
      return (range ? file.slice(range.start, range.end + 1) : file).stream();
    },
    async delete(key) {
      const path = pathOf(key);
      await rm(`${path}.type`, { force: true });
      await rm(path, { force: true });
    },
    async deletePrefix(prefix) {
      const path = pathOf(prefix);
      // Recursive, so the prefix must name its folder as written: `orgs//` resolves to every workspace's folder.
      if (`${relative(base, path).split(sep).join("/")}/` !== prefix) throw new Error(`not a folder prefix: ${prefix}`);
      await rm(path, { recursive: true, force: true });
    },
    async list(prefix, limit = 1000) {
      // Walk the deepest folder the prefix names, then keep the keys that start with the whole prefix.
      const folder = prefix.slice(0, prefix.lastIndexOf("/") + 1);
      const root = folder ? pathOf(folder) : base;
      let entries: Dirent[];
      try {
        entries = await readdir(root, { recursive: true, withFileTypes: true });
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
      // Every object's file or its `.type`: a write cut short before either is still named, for a clean to take.
      const keys = new Set<string>();
      for (const entry of entries) {
        if (!entry.isFile() || PART.test(entry.name)) continue;
        const name = relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/");
        keys.add(`${folder}${name.endsWith(".type") ? name.slice(0, -".type".length) : name}`);
      }
      return [...keys]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .slice(0, limit);
    },
    async signedUrl() {
      return null;
    },
  };
}
