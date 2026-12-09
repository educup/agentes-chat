import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDiskBlobStore } from "../src";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentes-blobs-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const bytes = (s: string) => new TextEncoder().encode(s);

test("files live at their key with their content type; listed by prefix; deleted", async () => {
  const store = createDiskBlobStore(dir);
  await store.put("orgs/o1/artifacts/a1/v1", bytes("%PDF"), { contentType: "application/pdf" });
  await store.put("orgs/o1/artifacts/a1/v2", bytes("v2"), { contentType: "text/plain" });
  await store.put("avatars/u1/abc.png", bytes("png"), { contentType: "image/png" });

  expect(await store.get("orgs/o1/artifacts/a1/v1")).toEqual({ body: bytes("%PDF"), contentType: "application/pdf" });
  // A plain file on disk, as uploaded (backups, inspection), readable by the server's user alone.
  expect(await readFile(join(dir, "orgs/o1/artifacts/a1/v1"), "utf8")).toBe("%PDF");
  const mode = async (path: string) => (await stat(join(dir, path))).mode & 0o777;
  expect(await mode("orgs")).toBe(0o700);
  expect(await mode("orgs/o1/artifacts/a1")).toBe(0o700);
  expect(await mode("orgs/o1/artifacts/a1/v1")).toBe(0o600);
  expect(await mode("orgs/o1/artifacts/a1/v1.type")).toBe(0o600);
  expect(await store.get("orgs/o1/artifacts/a1/v9")).toBeNull();
  expect(await store.signedUrl("avatars/u1/abc.png", { expiresInSeconds: 60 })).toBeNull();

  expect(await store.list("orgs/o1/")).toEqual(["orgs/o1/artifacts/a1/v1", "orgs/o1/artifacts/a1/v2"]);
  expect(await store.list("orgs/o1/artifacts/a1/v1")).toEqual(["orgs/o1/artifacts/a1/v1"]);
  expect(await store.list("orgs/o1/", 1)).toEqual(["orgs/o1/artifacts/a1/v1"]);
  expect(await store.list("orgs/nobody/")).toEqual([]);

  await store.delete("orgs/o1/artifacts/a1/v1");
  await store.delete("orgs/o1/artifacts/a1/v1");
  expect(await store.get("orgs/o1/artifacts/a1/v1")).toBeNull();
  expect(await store.list("")).toEqual(["avatars/u1/abc.png", "orgs/o1/artifacts/a1/v2"]);
});

test("a folder goes whole, folders inside it too, and only when the prefix names it as written", async () => {
  const store = createDiskBlobStore(dir);
  await store.put("orgs/o1/skills/s1/v1/clientes/acme/notes.md", bytes("x"), { contentType: "text/markdown" });
  await store.put("orgs/o2/artifacts/a1/v1", bytes("y"), { contentType: "text/plain" });
  // Each would reach past one folder (or name none).
  for (const prefix of ["orgs//", "orgs/o2/../", "orgs/o1", "", "../"]) {
    await expect(store.deletePrefix?.(prefix)).rejects.toThrow();
  }
  await store.deletePrefix?.("orgs/o1/");
  await store.deletePrefix?.("orgs/o1/");
  expect(await readdir(join(dir, "orgs"))).toEqual(["o2"]);
});

test("a key never reaches outside the folder", async () => {
  const store = createDiskBlobStore(join(dir, "files"));
  for (const key of ["../outside", "orgs/o1/../../../outside", "/etc/passwd", ""]) {
    await expect(store.put(key, bytes("x"), { contentType: "text/plain" })).rejects.toThrow();
    await expect(store.get(key)).rejects.toThrow();
    await expect(store.delete(key)).rejects.toThrow();
  }
  expect(await readdir(dir)).toEqual([]);
});

test("streamed: the file as it is read; nothing for a missing key", async () => {
  const store = createDiskBlobStore(dir);
  await store.put("orgs/o1/big", bytes("all of it"), { contentType: "application/zip" });
  expect(await new Response(await store.stream?.("orgs/o1/big")).text()).toBe("all of it");
  expect(await store.stream?.("orgs/o1/gone")).toBeNull();
  expect(store.stream?.("../outside")).rejects.toThrow("outside the files folder");
});

test("a range streams only its part, both ends included", async () => {
  const store = createDiskBlobStore(dir);
  await store.put("orgs/o1/clip", bytes("0123456789"), { contentType: "video/mp4" });
  expect(await new Response(await store.stream?.("orgs/o1/clip", { start: 2, end: 5 })).text()).toBe("2345");
  expect(await new Response(await store.stream?.("orgs/o1/clip", { start: 9, end: 9 })).text()).toBe("9");
  expect(await store.stream?.("orgs/o1/gone", { start: 0, end: 1 })).toBeNull();
});

test("a write cut short is still listed, so a clean takes it, and reads as nothing", async () => {
  const store = createDiskBlobStore(dir);
  const folder = "agent-images/o1/a1/";
  await store.put(`${folder}kept.webp`, bytes("kept"), { contentType: "image/webp" });
  // The server stopped after the file and before its `.type`, or the other way round.
  await mkdir(join(dir, folder), { recursive: true });
  await writeFile(join(dir, folder, "cut.webp"), bytes("half"));
  await writeFile(join(dir, folder, "typed.webp.type"), "image/webp");

  expect(await store.list(folder)).toEqual([`${folder}cut.webp`, `${folder}kept.webp`, `${folder}typed.webp`]);
  expect(await store.get(`${folder}cut.webp`)).toBeNull();
  expect(await store.get(`${folder}typed.webp`)).toBeNull();
  await store.delete(`${folder}cut.webp`);
  await store.delete(`${folder}typed.webp`);
  expect((await readdir(join(dir, folder))).sort()).toEqual(["kept.webp", "kept.webp.type"]);
  expect(await store.list(folder)).toEqual([`${folder}kept.webp`]);
});

test("a write cut short leaves the object as it was: the same picture written again never truncates it", async () => {
  const store = createDiskBlobStore(dir);
  const key = "agent-images/o1/a1/0123456789abcdef.webp";
  const kept = bytes("the picture as it was stored");
  await store.put(key, kept, { contentType: "image/webp" });
  // Another process writes 64 KB over it and is stopped after its first kilobyte (the file size limit kills it there,
  // as a server stopped mid-upload would be).
  const writer = join(import.meta.dir, "fixtures", "disk-put.ts");
  const run = Bun.spawnSync(
    ["sh", "-c", 'ulimit -f 1 && exec "$0" "$1" "$2" "$3"', process.execPath, writer, dir, key],
    {
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    },
  );
  expect(run.exitCode).not.toBe(0);
  expect(run.stdout.toString()).not.toContain("written");

  expect(await store.get(key)).toEqual({ body: kept, contentType: "image/webp" });
  expect(await readFile(join(dir, key))).toEqual(Buffer.from(kept));
  // What it left beside it is no object: never listed, so never served or exported.
  expect(await store.list("agent-images/o1/a1/")).toEqual([key]);
  await store.deletePrefix?.("agent-images/o1/");
  expect(await readdir(join(dir, "agent-images"))).toEqual([]);
});
