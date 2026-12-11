import { afterEach, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { runMigration } from "@agenteschat/db/testing";
import { type Fixture, setup } from "./fixtures";

// ADR 0016 addendum of 2026-12-09: a server's tools come in working; rows stored before that, with no level, take the
// one a new tool would.

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

test("tools stored with no level take the arrival level: the suggestion, approval when sensitive or a guess", async () => {
  f = await setup();
  const orgId = f.org.id;
  const [c] = await f.db
    .insert(schema.connectorConnections)
    .values({
      orgId,
      connector: "custom:deals",
      label: "Deals",
      serverUrl: "https://deals.example.com/mcp",
      authType: "none",
      toolPrefix: "deals",
    })
    .returning();
  if (!c) throw new Error("no connection");
  const tool = (name: string, over: Partial<typeof schema.customTools.$inferInsert>) => ({
    orgId,
    connectionId: c.id,
    name,
    ...over,
  });
  await f.db.insert(schema.customTools).values([
    tool("list_deals", { suggestedAccess: "read", suggestionSource: "verb" }),
    tool("update_deal", { suggestedAccess: "write", suggestionSource: "verb" }),
    tool("delete_deal", { suggestedAccess: "approval", suggestionSource: "verb", sensitive: true }),
    tool("export_report", { suggestedAccess: "read", suggestionSource: "annotation", sensitive: true }),
    tool("track_pixel", { suggestedAccess: "write", suggestionSource: "judge" }),
    tool("run_report", { suggestedAccess: "approval", suggestionSource: "judge_failed" }),
    tool("ping", {}),
    // Levels already set stay theirs.
    tool("archive_deal", { suggestedAccess: "write", suggestionSource: "verb", access: "off" }),
    tool("sync_deals", { suggestedAccess: "read", suggestionSource: "judge", access: "write" }),
  ]);

  await runMigration(f.db, "custom_tools_level_on_arrival");

  const rows = await f.db.select().from(schema.customTools);
  expect(Object.fromEntries(rows.map((t) => [t.name, t.access]))).toEqual({
    list_deals: "read",
    update_deal: "write",
    delete_deal: "approval",
    export_report: "approval",
    track_pixel: "approval",
    run_report: "approval",
    ping: "approval",
    archive_deal: "off",
    sync_deals: "write",
  });
  // Nobody set them: a guess stays marked new until a person picks its level.
  expect(rows.every((t) => t.confirmedAt === null)).toBe(true);
});
