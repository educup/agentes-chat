import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * ADR 0283 §5, §13: held words are stored out of band (`message_held_text`), so every reader gets an empty body and
 * blanked meta by default. Only two accessors read them back: the people serializers (`heldWordsForPeople`) and the run
 * accessors of `personal-agents/admit.ts` (`heldWordsForRun`, behind `admitHeld`/`readAsRun`). This keeps it so; the
 * behavior of each kind of default reader is in `personal-agents-reach.test.ts` ("round 6").
 */

const SRC = join(import.meta.dir, "..", "src");
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
const files = sources(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, "utf8") }));

describe("held words have two doors (ADR 0283 §13)", () => {
  test("only `personal-agents/held-text.ts` reads `message_held_text`", () => {
    // A workspace reset names it only to erase it with the rest of the workspace's messages.
    const erasers = new Set(["workspace-reset.ts"]);
    const readers = files
      .filter((f) => !erasers.has(f.file) && /message_held_text|messageHeldText/.test(f.text))
      .map((f) => f.file);
    expect(readers).toEqual(["personal-agents/held-text.ts"]);
    const reset = files.find((f) => f.file === "workspace-reset.ts")?.text ?? "";
    expect(reset.match(/message_held_text/g)?.length).toBe(1);
  });

  test("the run door opens only in `admit.ts`; the people door only in the people serializers", () => {
    const using = (name: string) =>
      files
        .filter((f) => f.file !== "personal-agents/held-text.ts" && new RegExp(`\\b${name}\\b`).test(f.text))
        .map((f) => f.file)
        .sort();
    expect(using("heldWordsForRun")).toEqual(["personal-agents/admit.ts"]);
    // A follow-up's returns, listed for a person, are a people view too (thirty-third round).
    expect(using("heldWordsForPeople")).toEqual(["follow-through.ts", "messages.ts", "personal-agents/activity.ts"]);
  });
});
