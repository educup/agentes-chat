import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * ADR 0283 §5: every write a run held to an audience makes passes one check under the audience lock. Messages, file
 * versions and live documents' changes carry the run, so the `personal_audience_gate` trigger refuses one that
 * skipped it. What moves or shares a file (`artifacts.channel_id`, `share*`, `deleted_at`) carries no run: each such
 * writer is enumerated here and either checks a held agent's write (`fileDeliveryRefusal`, `heldFileWriteRefusal`)
 * or says why no run reaches it. A new writer fails this test until it does one or the other.
 */

const SRC = join(import.meta.dir, "..", "src");

/** Writers no run reaches, and why. Keyed `file:function`. */
const NO_RUN: Record<string, string> = {
  "artifacts.ts:surfaceRoomFiles":
    "boot, off any run: narrows a room's file to the DM of the one person its run was for",
  "artifacts.ts:setFileSharing": "a person's act (`userId`), never a run's",
  "artifacts.ts:setFileAccess": "a person's act (`userId`), never a run's",
  "artifacts.ts:deleteArtifact": "a person's act (`userId`), never a run's; deleting narrows",
  "artifacts.ts:restoreArtifact": "a person's act (`userId`), never a run's",
  "artifacts.ts:purgeArtifactNow": "a person's act (`userId`), never a run's; purging narrows",
  "channel-deletion.ts:purgeChannel": "deletes with its conversation: narrows",
  "confidential-prune.ts:pruneThread": "deletes a confidential thread's files: narrows",
  "message-deletion.ts:removeAttachments": "a person's deletion of a message takes its own files with it: narrows",
};

/** The columns that decide who reads a file. */
const PLACEMENT = /\b(channelId|threadId|share|shareUserIds|shareRoleIds|deletedAt)\s*:/;
const GATES = /\b(fileDeliveryRefusal|heldFileWriteRefusal)\(/;

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });

/** Each `update(artifacts)` that sets a placement column, with the function it is in and that function's body. */
function placementWriters() {
  const out: { key: string; gated: boolean }[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, "utf8");
    const starts = [...text.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].map((m) => ({
      at: m.index ?? 0,
      name: m[1] ?? "?",
    }));
    for (const m of text.matchAll(/\.update\((?:schema\.)?artifacts\)/g)) {
      const at = m.index ?? 0;
      const set = text.slice(at, at + 700).match(/\.set\(\{([\s\S]*?)\}\)/);
      if (!set?.[1] || !PLACEMENT.test(set[1])) continue;
      const i = starts.filter((s) => s.at < at).length - 1;
      const fn = starts[i];
      const body = text.slice(fn?.at ?? 0, starts[i + 1]?.at ?? text.length);
      out.push({ key: `${relative(SRC, path)}:${fn?.name ?? "?"}`, gated: GATES.test(body) });
    }
  }
  return out;
}

describe("held runs' file placement writers (ADR 0283 §5)", () => {
  const writers = placementWriters();

  test("finds the writers it knows", () => {
    const keys = new Set(writers.map((w) => w.key));
    for (const known of ["artifacts.ts:moveToSharedDrive", "issues.ts:keepFilesWithTask", ...Object.keys(NO_RUN)]) {
      expect(keys.has(known)).toBe(true);
    }
  });

  test("each checks a held run's write or says why no run reaches it", () => {
    const unexplained = writers.filter((w) => !w.gated && !NO_RUN[w.key]).map((w) => w.key);
    expect(unexplained).toEqual([]);
  });

  test("a writer said to be off any run takes no agent actor", () => {
    const agentish = writers
      .filter((w) => NO_RUN[w.key] && w.key !== "artifacts.ts:surfaceRoomFiles")
      .filter((w) => {
        const [file, name] = w.key.split(":");
        const text = readFileSync(join(SRC, file ?? ""), "utf8");
        const head = text.match(new RegExp(`function ${name}\\(([\\s\\S]*?)\\)\\s*[:{]`));
        return /ArtifactActor|IssueActor|runId/.test(head?.[1] ?? "");
      })
      .map((w) => w.key);
    expect(agentish).toEqual([]);
  });
});

/** Each `transaction(async (tx) => { … })` body of `text`, braces balanced. */
function transactionBodies(text: string) {
  const out: { at: number; body: string }[] = [];
  for (const m of text.matchAll(/\.transaction\(async \(tx\) => \{/g)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth > 0; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
    }
    out.push({ at: m.index ?? 0, body: text.slice(start, i) });
  }
  return out;
}

describe("the audience lock comes first (ADR 0283 §5)", () => {
  const LOCKS = /\b(relayLock|audienceFirst|lockAudience)\(/;
  const WRITES = /\b(insertMessage|deliverNotice|deliverNoticeToRun|handBack)\(/;

  for (const file of ["consultations.ts", "works.ts"]) {
    test(`${file}: a transaction that relays or writes a run's words locks the audience before any row`, () => {
      const text = readFileSync(join(SRC, file), "utf8");
      const late = transactionBodies(text)
        .filter(({ body }) => WRITES.test(body))
        .filter(({ body }) => {
          const lock = body.search(LOCKS);
          const row = body.indexOf('.for("update")');
          return lock < 0 || (row >= 0 && row < lock);
        })
        .map(({ at }) => `${file}:${text.slice(0, at).split("\n").length}`);
      expect(late).toEqual([]);
    });
  }
});
