import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

interface Journal {
  version: string;
  dialect: string;
  entries: { idx: number; tag: string; when: number }[];
}

const base = process.argv[2];
if (!base) throw new Error("Usage: bun scripts/check-fork-migrations.ts <next-base-ref>");

const migrations = "packages/db/migrations";
const journalFile = `${migrations}/meta/_journal.json`;
const baseCommit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], {
  encoding: "utf8",
}).trim();
const before = JSON.parse(
  execFileSync("git", ["show", `${baseCommit}:${journalFile}`], { encoding: "utf8" }),
) as Journal;
const journal = JSON.parse(readFileSync(journalFile, "utf8")) as Journal;

const indices = new Set<number>();
const tags = new Set<string>();
let previousWhen = -Infinity;
let previousNumber = -Infinity;
for (const { idx, tag, when } of journal.entries) {
  if (!Number.isSafeInteger(idx) || indices.has(idx)) throw new Error(`Invalid or duplicate migration idx ${idx}`);
  if (!/^\d{4,}_[a-z0-9_]+$/.test(tag) || tags.has(tag)) throw new Error(`Invalid or duplicate migration tag ${tag}`);
  if (!Number.isSafeInteger(when) || when <= previousWhen) throw new Error(`Migration ${tag} must have a later when`);
  const number = Number(tag.split("_", 1)[0]);
  if (number <= previousNumber) throw new Error(`Migration ${tag} must have a higher number`);
  if (!existsSync(`${migrations}/${tag}.sql`)) throw new Error(`Missing SQL for migration ${tag}`);
  indices.add(idx);
  tags.add(tag);
  previousWhen = when;
  previousNumber = number;
}

const { entries, ...metadata } = journal;
const { entries: prefix, ...baseMetadata } = before;
if (!isDeepStrictEqual(metadata, baseMetadata)) throw new Error("Migration journal metadata changed");
for (const [position, entry] of prefix.entries()) {
  if (!isDeepStrictEqual(entries[position], entry)) {
    throw new Error(`Migration journal diverges from next at ${entry.tag}. Append migrations after next's last entry.`);
  }
}

const changed = new Set(
  execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", baseCommit, "--", migrations], {
    encoding: "utf8",
  }).split("\0"),
);
for (const { tag } of prefix) {
  if (changed.has(`${migrations}/${tag}.sql`)) throw new Error(`SQL for existing migration ${tag} changed`);
}

console.log(`Migration journal preserves ${prefix.length} entries and adds ${entries.length - prefix.length}.`);
