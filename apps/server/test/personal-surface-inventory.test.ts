import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { personalSurfaceInventory, repo } from "./personal-surface-inventory";

const table = "docs/adr/0283-personal-surface-inventory.tsv";

test("each personal-agent boundary has a current privacy classification", async () => {
  const rows = readFileSync(resolve(repo, table), "utf8").trimEnd().split("\n");
  expect(rows.shift()).toBe("surface\tentry\tclassification\tguard or reason");
  const classified = new Set<string>();
  for (const row of rows) {
    const [surface, entry, classification, guard, extra] = row.split("\t");
    expect(extra, row).toBeUndefined();
    expect(entry, row).toBeTruthy();
    expect(["personal-safe", "not-personal-reachable"], row).toContain(classification ?? "");
    expect(guard?.trim(), row).toBeTruthy();
    const key = `${surface}\t${entry}`;
    expect(classified.has(key), key).toBe(false);
    classified.add(key);
  }

  const inventory = await personalSurfaceInventory();
  const found = new Set(inventory.map(({ surface, entry }) => `${surface}\t${entry}`));
  const missing = [...found].filter((key) => !classified.has(key));
  const stale = [...classified].filter((key) => !found.has(key));
  expect([...missing.map((key) => `Classify: ${key}`), ...stale.map((key) => `Remove or update: ${key}`)]).toEqual([]);
}, 45_000);
