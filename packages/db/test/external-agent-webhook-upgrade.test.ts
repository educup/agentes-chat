import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { appliedMigrations, assertMigrationsMatch, type Database, knownMigrations } from "../src";
import { migrateInSteps, migrationsFolder } from "../src/client";

const journal = knownMigrations(migrationsFolder);
const from = journal.findIndex((migration) => migration.tag === "0412_external_agents") + 1;

test.each(["fresh", "next"] as const)(
  "fork migration order on a %s database",
  async (source) => {
    expect(from).toBeGreaterThan(0);
    expect(journal.slice(from, from + 2).map((entry) => entry.tag)).toEqual([
      "0413_approval_decided_via_app",
      "0415_external_agent_webhook_auth",
    ]);
    const pg = new PGlite({ extensions: { vector } });
    const db = drizzle(pg) as unknown as Database;
    try {
      if (source === "next") {
        await migrateInSteps(db, migrationsFolder, from);
        await assertMigrationsMatch(db, migrationsFolder);
        expect(await appliedMigrations(db)).toHaveLength(from);
      }
      await migrateInSteps(db, migrationsFolder);
      await assertMigrationsMatch(db, migrationsFolder);
      expect(await appliedMigrations(db)).toHaveLength(journal.length);
      const { rows } = await pg.query<{ column_name: string }>(
        "select column_name from information_schema.columns where column_name = 'webhook_auth' or column_name = 'decided_via_app'",
      );
      expect(rows.map((row) => row.column_name).sort()).toEqual(["decided_via_app", "webhook_auth"]);
    } finally {
      await pg.close();
    }
  },
  180_000,
);
