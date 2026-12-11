import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Database, rowsOf, schema, sql } from "@agenteschat/db";
import { createTestDatabase } from "@agenteschat/db/testing";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresSearchResolver, type SearchIndex } from "../src";
import { foldedTsv } from "../src/search";

let db: Database;
let close: () => Promise<void>;
let index: SearchIndex;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
  const [org] = await db.insert(schema.organizations).values({ name: "Example Co" }).returning();
  if (!org) throw new Error("no org");
  index = await createPostgresSearchResolver(db).forOrg(org.id);
  const doc = (body: string, daysAgo: number) => ({
    orgId: org.id,
    kind: "message" as const,
    sourceId: crypto.randomUUID(),
    channelIds: [],
    body,
    createdAt: new Date(Date.now() - daysAgo * 86_400_000),
  });
  // The inflected one is newer: only the exact match can put the other first.
  await index.upsert([
    doc("o anúncio da campanha foi aprovado", 3),
    doc("novos anúncios de março", 1),
    doc("reunião de planejamento na sexta", 2),
  ]);
});
afterEach(() => close());

const find = async (text: string, extra: { match?: "all" | "any"; minTextRank?: number } = {}) =>
  (await index.query({ text, visibleChannelIds: [], ...extra })).map((h) => h.snippet);

test("a word finds its inflections, the exact form first", async () => {
  expect(await find("anúncio")).toEqual(["o anúncio da campanha foi aprovado", "novos anúncios de março"]);
  expect(await find("anúncio", { match: "any" })).toEqual([
    "o anúncio da campanha foi aprovado",
    "novos anúncios de março",
  ]);
  // Every word must still match in `all`; short words match whole only.
  expect(await find("anúncio março")).toEqual(["novos anúncios de março"]);
  expect(await find("de")).toHaveLength(2);
  // A phrase or an excluded word keeps its meaning.
  expect(await find("anúncio -março")).toEqual(["o anúncio da campanha foi aprovado"]);
});

test("accents don't matter, on either side", async () => {
  expect(await find("anuncio")).toHaveLength(2);
  expect(await find("REUNIAO")).toEqual(["reunião de planejamento na sexta"]);
  expect(await find("marco", { match: "any" })).toEqual(["novos anúncios de março"]);
  expect(await find("sêxta")).toEqual(["reunião de planejamento na sexta"]);
  // With unaccent installed it folds past Latin accents too.
  expect(rowsOf(await db.execute(sql`select search_fold('Ærø') as f`))).toEqual([{ f: "AEro" }]);
});

test("a typo finds the closest documents when the words match nothing; never in a run's context", async () => {
  expect(await find("planejamneto")).toEqual(["reunião de planejamento na sexta"]);
  expect(await find("anucio", { match: "any" })).toContain("o anúncio da campanha foi aprovado");
  expect(await find("xylofone quixotic")).toEqual([]);
  expect(await find("planejamneto", { match: "any", minTextRank: 0.01 })).toEqual([]);
});

test("without pg_trgm there is no typo fallback, and the rest works", async () => {
  await db.execute(sql`drop extension pg_trgm`);
  const [org] = await db.select().from(schema.organizations);
  if (!org) throw new Error("no org");
  index = await createPostgresSearchResolver(db).forOrg(org.id);
  expect(await find("planejamneto")).toEqual([]);
  expect(await find("anuncio")).toHaveLength(2);
});

test("full-text search reads the folded index", async () => {
  const t = schema.searchDocuments;
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`set local enable_seqscan = off`);
    return tx.execute(sql`explain select ${t.id} from ${t} where ${foldedTsv} @@ to_tsquery('simple', 'anuncio:*')`);
  });
  expect(JSON.stringify(rowsOf(plan))).toContain("search_documents_fold_idx");
});

test("without unaccent the migration still folds Latin accents", async () => {
  const bare = new PGlite();
  try {
    const migration = readFileSync(new URL("../../db/migrations/0439_search_fold.sql", import.meta.url), "utf8");
    // Its first statement: the rest builds the index of a table a bare database doesn't have.
    await bare.exec(migration.split("--> statement-breakpoint")[0] ?? "");
    const { rows } = await bare.query<{ folded: string; extensions: string[] }>(
      `select search_fold('Anúncio São Paulo, Ærø, Łódź') as folded,
        array(select extname from pg_extension order by extname)::text[] as extensions`,
    );
    expect(rows[0]).toEqual({ folded: "Anuncio Sao Paulo, Æro, Lodz", extensions: ["plpgsql"] });
  } finally {
    await bare.close();
  }
});
