import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { rowsOf, sql } from "../src";
import { migrateInSteps, migrationsFolder } from "../src/client";
import { createTestDatabase, runMigration } from "./pglite";

const migrations = readMigrationFiles({ migrationsFolder });
/** 0215 adds channel_kind's `task`, and 0229 uses it: a server from before 0215 meets both in one update. */
const beforeTask = migrations.findIndex((m) => m.sql.some((s) => s.includes("ADD VALUE 'task'")));
/** The migration that builds the outbox's indexes, and so must not hold the queue's writes while it does. */
const beforeBusy = migrations.findIndex((m) => m.sql.some((s) => s.includes('"outbox_created_idx"')));
/** The indexes it builds concurrently. */
const BUSY = "array['outbox_created_idx', 'outbox_run_jobs_idx', 'agent_run_steps_tool_calls_idx']::regclass[]";

/** Why Postgres refuses the pending migrations as Drizzle's own migrate runs them: all in one transaction. */
const refusal = (db: Parameters<typeof migrate>[0]) =>
  migrate(db, { migrationsFolder }).then(
    () => "",
    (e: Error & { cause?: Error }) => e.cause?.message ?? e.message,
  );

test("a database several versions behind migrates in one go, enum values added and used on the way", async () => {
  expect(beforeTask).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  try {
    await migrateInSteps(db, migrationsFolder, beforeTask);
    expect(await refusal(db)).toContain('unsafe use of new value "task"');
    await migrateInSteps(db, migrationsFolder);
    const { rows } = await pg.query<{ n: number }>("select count(*)::int as n from drizzle.__drizzle_migrations");
    expect(rows[0]?.n).toBe(migrations.length);
  } finally {
    await pg.close();
  }
}, 180_000);

test("an index of a busy table is built in no transaction, and again when a build left it invalid", async () => {
  expect(beforeBusy).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  const state = async () => {
    const { rows } = await pg.query(
      `select (select count(*)::int from drizzle.__drizzle_migrations) as applied,
              (select count(*)::int from pg_index where indexrelid = any (${BUSY}) and indisvalid) as valid`,
    );
    return rows[0];
  };
  try {
    await migrateInSteps(db, migrationsFolder, beforeBusy);
    expect(await refusal(db)).toContain("CONCURRENTLY cannot run inside a transaction block");
    await migrateInSteps(db, migrationsFolder, beforeBusy + 1);
    expect(await state()).toEqual({ applied: beforeBusy + 1, valid: 3 });
    // Builds that were cut short: their indexes are there, invalid, and the migration unrecorded.
    await pg.exec(
      `update pg_index set indisvalid = false where indexrelid = any (${BUSY});
       delete from drizzle.__drizzle_migrations where created_at = ${migrations[beforeBusy]?.folderMillis}`,
    );
    await migrateInSteps(db, migrationsFolder);
    expect(await state()).toEqual({ applied: migrations.length, valid: 3 });
  } finally {
    await pg.close();
  }
}, 180_000);

test("the run and lane indexes build concurrently, and again over a build that was cut short", async () => {
  const at = migrations.findIndex((m) => m.sql.some((s) => s.includes('"outbox_pending_kind_idx"')));
  expect(at).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  const valid = async () => {
    const { rows } = await pg.query<{ n: number }>(
      `select count(*)::int as n from pg_index
        where indexrelid = any (array['audit_log_run_action_idx', 'outbox_pending_kind_idx']::regclass[]) and indisvalid`,
    );
    return rows[0]?.n;
  };
  try {
    await migrateInSteps(db, migrationsFolder, at);
    expect(await refusal(db)).toContain("CONCURRENTLY cannot run inside a transaction block");
    await migrateInSteps(db, migrationsFolder, at + 1);
    expect(await valid()).toBe(2);
    await pg.exec(
      `update pg_index set indisvalid = false
         where indexrelid = any (array['audit_log_run_action_idx', 'outbox_pending_kind_idx']::regclass[]);
       delete from drizzle.__drizzle_migrations where created_at = ${migrations[at]?.folderMillis}`,
    );
    await migrateInSteps(db, migrationsFolder);
    expect(await valid()).toBe(2);
  } finally {
    await pg.close();
  }
}, 180_000);

test("the open jobs' key index: one built by hand is kept, one a cut-short build left invalid is built again", async () => {
  const { db, close } = await createTestDatabase();
  const index = async () =>
    rowsOf<{ oid: number; valid: boolean }>(
      await db.execute(
        sql`select indexrelid::int as oid, indisvalid as valid from pg_index where indexrelid = 'outbox_open_dedupe2_idx'::regclass`,
      ),
    )[0];
  try {
    const built = await index();
    expect(built?.valid).toBe(true);
    await runMigration(db, "outbox_open_dedupe");
    expect(await index()).toEqual(built);

    await db.execute(
      sql`update pg_index set indisvalid = false where indexrelid = 'outbox_open_dedupe2_idx'::regclass`,
    );
    await runMigration(db, "outbox_open_dedupe");
    expect(await index()).toMatchObject({ valid: true });
    expect((await index())?.oid).not.toBe(built?.oid);
    const left = await db.execute(sql`select 1 from pg_class where relname = 'outbox_open_dedupe_idx'`);
    expect(rowsOf(left)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("personal-agent checks validate after the migration that adds the checks commits", async () => {
  const added = migrations.findIndex((m) => m.sql.some((s) => s.includes('ADD CONSTRAINT "agents_personal_shape"')));
  expect(added).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  const checked = async () => {
    const { rows } = await pg.query<{ convalidated: boolean }>(
      "select convalidated from pg_constraint where conname in ('agents_scope', 'agents_personal_shape') order by conname",
    );
    return rows.map((row) => row.convalidated);
  };
  const journal = async () =>
    (
      await pg.query<{ hash: string; created_at: string }>(
        "select hash, created_at::text from drizzle.__drizzle_migrations order by created_at",
      )
    ).rows;
  const expected = migrations.map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) }));
  try {
    // The deployed fork through 0421 is the baseline immediately before the separate core migrations.
    await migrateInSteps(db, migrationsFolder, added);
    expect(await journal()).toEqual(expected.slice(0, added));
    const orgId = crypto.randomUUID();
    await pg.query("insert into organizations (id, name) values ($1, 'Existing workspace')", [orgId]);
    await pg.query(
      "insert into agents (org_id, name, handle, model) values ($1, 'Existing agent', 'example', 'example')",
      [orgId],
    );

    await migrateInSteps(db, migrationsFolder, added + 1);
    expect(await checked()).toEqual([false, false]);
    await migrateInSteps(db, migrationsFolder);
    expect(await checked()).toEqual([true, true]);
    expect(await journal()).toEqual(expected);
    expect((await pg.query("select handle, scope, ceded_handles from agents where org_id = $1", [orgId])).rows).toEqual(
      [{ handle: "example", scope: "workspace", ceded_handles: [] }],
    );
    const indexNames = await pg.query<{ name: string }>(
      `select indexrelid::regclass::text as name from pg_index
       where indexrelid = any (array['agents_workspace_handle', 'agents_personal_handle']::regclass[]) and indisvalid
       order by name`,
    );
    expect(indexNames.rows.map(({ name }) => name)).toEqual(["agents_personal_handle", "agents_workspace_handle"]);
    await migrateInSteps(db, migrationsFolder);
    expect(await journal()).toEqual(expected);
  } finally {
    await pg.close();
  }
}, 180_000);

test("the gateway usage column is added on a fresh database and after the fork's production journal", async () => {
  const gateway = migrations.findIndex(({ sql }) =>
    sql.some((statement) => statement.includes('ADD COLUMN "gateway_usage"')),
  );
  const approvals = migrations.findIndex(({ sql }) =>
    sql.some((statement) => statement.includes('ADD COLUMN "decided_via_app"')),
  );
  expect(approvals).toBeGreaterThan(0);
  expect(gateway).toBeGreaterThan(approvals);
  const beforeSync = approvals;
  for (const upgrade of [false, true]) {
    const pg = new PGlite({ extensions: { vector } });
    const db = drizzle(pg);
    try {
      const applied = async () =>
        (
          await pg.query<{ hash: string; created_at: string }>(
            "select hash, created_at::text from drizzle.__drizzle_migrations order by created_at",
          )
        ).rows;
      const columns = async () =>
        (
          await pg.query<{ column_name: string }>(`
        select column_name from information_schema.columns where
          (table_name = 'usage_records' and column_name = 'gateway_usage') or
          (table_name = 'approvals' and column_name = 'decided_via_app')
        order by column_name
      `)
        ).rows.map(({ column_name }) => column_name);
      const baseline = migrations.slice(0, beforeSync).map(({ hash, folderMillis }) => ({
        hash,
        created_at: String(folderMillis),
      }));
      if (upgrade) {
        // In the fork this includes external agents and precedes the official upstream sync.
        await migrateInSteps(db, migrationsFolder, beforeSync);
        expect(await applied()).toEqual(baseline);
        expect(await columns()).toEqual([]);
        await pg.exec(`insert into usage_records
          (id, org_id, provider, model, requested_model, input_tokens, output_tokens, cost_nano_usd)
          values (gen_random_uuid(), gen_random_uuid(), 'openai', 'example', 'example', 5, 7, 123)`);
      }
      await migrateInSteps(db, migrationsFolder);
      const installed = await applied();
      expect(installed.slice(0, beforeSync)).toEqual(baseline);
      expect(installed).toEqual(
        migrations.map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) })),
      );
      expect(await columns()).toEqual(["decided_via_app", "gateway_usage"]);
      if (upgrade) {
        expect((await pg.query("select cost_nano_usd::int as cost, gateway_usage from usage_records")).rows).toEqual([
          { cost: 123, gateway_usage: null },
        ]);
      }
    } finally {
      await pg.close();
    }
  }
}, 180_000);

test("existing quota deadlines become durably private when the outbox column is added", async () => {
  const at = migrations.findIndex((m) => m.sql.some((s) => s.includes('ADD COLUMN "usage_deadline"')));
  expect(at).toBeGreaterThan(0);
  const pg = new PGlite({ extensions: { vector } });
  const db = drizzle(pg);
  const retimed = crypto.randomUUID();
  const ordinary = crypto.randomUUID();
  const scheduled = "2026-12-09T18:30:00.000Z";
  try {
    await migrateInSteps(db, migrationsFolder, at);
    await pg.query(
      `insert into outbox (id, kind, status, payload, next_attempt_at)
       values ($1, 'agent_run.execute', 'failed', '{"usageDeadline":{"source":"plan"}}', $3),
              ($2, 'agent_run.execute', 'pending', '{}', $3)`,
      [retimed, ordinary, scheduled],
    );
    await migrateInSteps(db, migrationsFolder, at + 1);
    const { rows } = await pg.query(
      `select id, usage_deadline, next_attempt_at = $3::timestamptz as deadline_kept
       from outbox where id in ($1, $2) order by id = $1 desc`,
      [retimed, ordinary, scheduled],
    );
    expect(rows).toEqual([
      { id: retimed, usage_deadline: { protected: true }, deadline_kept: true },
      { id: ordinary, usage_deadline: null, deadline_kept: true },
    ]);
  } finally {
    await pg.close();
  }
}, 180_000);
