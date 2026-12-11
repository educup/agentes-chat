import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { type Database, knownMigrations } from "../src";
import { migrateInSteps, migrationsFolder } from "../src/client";

const journal = knownMigrations(migrationsFolder);
const before = journal.findIndex((migration) => migration.tag === "0430_privacy_audiences");

/**
 * Migration 0430 places what Telegram bots kept before audiences were recorded: a personal bot's rows are its
 * person's, a team bot's the team's, and a bot moved to the team (its audit says when) keeps its earlier rows unset,
 * which nobody reads. Only Telegram connections read when they moved, so only they are backfilled.
 */
test("0430 backfills Telegram audiences and when a bot moved to the team", async () => {
  expect(before).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg) as unknown as Database;
  try {
    await migrateInSteps(db, migrationsFolder, before);
    const org = "11111111-1111-4111-8111-111111111111";
    // One live Telegram bot per workspace and person: the moved one lives in another workspace.
    const other = "11111111-1111-4111-8111-111111111112";
    const [personal, team, moved, movedMcp] = [
      "22222222-2222-4222-8222-222222222221",
      "22222222-2222-4222-8222-222222222222",
      "22222222-2222-4222-8222-222222222223",
      "22222222-2222-4222-8222-222222222224",
    ];
    await pg.exec(`
        insert into organizations (id, name) values ('${org}', 'Acme'), ('${other}', 'Beta');
        insert into users (id, name, email) values ('u1', 'Ana', 'ana@example.com');
        insert into connector_connections (id, org_id, connector, label, server_url, auth_type, tool_prefix, owner_user_id, created_at) values
          ('${personal}', '${org}', 'telegram', 'Mine', '', 'api_key', 'tg_mine', 'u1', '2026-11-01'),
          ('${team}', '${org}', 'telegram', 'Team', '', 'api_key', 'tg_team', null, '2026-11-01'),
          ('${moved}', '${other}', 'telegram', 'Moved', '', 'api_key', 'tg_moved', null, '2026-11-01'),
          ('${movedMcp}', '${org}', 'linear', 'Linear', '', 'api_key', 'linear', null, '2026-11-01');
        insert into audit_log (id, org_id, actor_type, actor_id, action, target_type, target_id, created_at) values
          (gen_random_uuid(), '${other}', 'person', 'u1', 'connector.moved', 'connector_connection', '${moved}', '2026-11-05'),
          (gen_random_uuid(), '${other}', 'person', 'u1', 'connector.moved', 'connector_connection', '${moved}', '2026-11-07'),
          (gen_random_uuid(), '${org}', 'person', 'u1', 'connector.moved', 'connector_connection', '${movedMcp}', '2026-11-06');
        insert into telegram_updates (org_id, connection_id, update_id, chat_id, chat_type, kind) values
          ('${org}', '${personal}', 1, '5', 'private', 'message'),
          ('${org}', '${team}', 2, '5', 'private', 'message'),
          ('${other}', '${moved}', 3, '5', 'private', 'message');
      `);
    await migrateInSteps(db, migrationsFolder, before + 1);
    const { rows: updates } = await pg.query<{
      connection_id: string;
      audience: string | null;
      audience_user_id: string | null;
    }>("select connection_id, audience, audience_user_id from telegram_updates order by update_id");
    expect(updates).toEqual([
      { connection_id: personal, audience: "person", audience_user_id: "u1" },
      { connection_id: team, audience: "team", audience_user_id: null },
      { connection_id: moved, audience: null, audience_user_id: null },
    ]);
    const { rows: connections } = await pg.query<{ id: string; moved: string | null }>(
      "select id, to_char(moved_to_team_at at time zone 'UTC', 'YYYY-MM-DD') as moved from connector_connections order by id",
    );
    expect(connections).toEqual([
      { id: personal, moved: null },
      { id: team, moved: null },
      // Its latest move.
      { id: moved, moved: "2026-11-07" },
      // Not a Telegram bot: nothing reads when it moved.
      { id: movedMcp, moved: null },
    ]);
  } finally {
    await pg.close();
  }
}, 180_000);
