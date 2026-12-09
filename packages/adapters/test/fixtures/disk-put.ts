// A put of 64 KB over `key` in the disk store at `dir`, run in a process a test stops partway (`ulimit -f`).
import { createDiskBlobStore } from "../../src/blob-disk";

const [dir, key] = process.argv.slice(2) as [string, string];
await createDiskBlobStore(dir).put(key, new Uint8Array(64 * 1024).fill(7), { contentType: "image/webp" });
console.log("written");
