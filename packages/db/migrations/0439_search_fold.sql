-- Accent folding for full-text search: "anuncio" finds "anúncio" and the other way round. `search_fold` is IMMUTABLE so
-- an index can use it (unaccent() itself is only STABLE, its dictionary being looked up at run time).
-- Both extensions are optional: a server without them (no contrib, no rights to create one) still migrates. Without
-- unaccent, `search_fold` strips the Latin accents with translate(); without pg_trgm, search has no typo fallback.
-- Its body is fixed once an index uses it: a later change has to rebuild "search_documents_fold_idx".
-- No transaction holds this migration (`migrateInSteps`): Postgres refuses CONCURRENTLY inside one, and search_documents
-- (one row per message) is written all the time. A statement that fails leaves the migration unrecorded and the next
-- start runs it whole again: each statement stands that, and the index is dropped and built again after the function.
DO $do$
DECLARE
  unaccent_schema text;
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS unaccent;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'unaccent not available: search folds accents with translate()';
  END;
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm not available: search has no typo fallback';
  END;
  SELECT n.nspname INTO unaccent_schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'unaccent';
  IF unaccent_schema IS NOT NULL THEN
    EXECUTE format(
      $f$CREATE OR REPLACE FUNCTION search_fold(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
        AS $b$ SELECT %1$I.unaccent(%2$L::regdictionary, $1) $b$$f$,
      unaccent_schema, format('%I.unaccent', unaccent_schema));
  ELSE
    CREATE OR REPLACE FUNCTION search_fold(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
      AS $b$ SELECT translate($1,
        'ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÑÒÓÔÕÖÙÚÛÜÝàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžøØłŁđĐı',
        'AAAAAACEEEEIIIINOOOOOUUUUYaaaaaaceeeeiiiinooooouuuuyyAaAaAaCcCcCcCcDdEeEeEeEeEeGgGgGgGgHhIiIiIiIiIJjKkLlLlLlNnNnNnOoOoOoRrRrRrSsSsSsSsTtTtUuUuUuUuUuUuWwYyYZzZzZzoOlLdDi') $b$;
  END IF;
END $do$;--> statement-breakpoint
-- One pass over the table to build it; rows are neither rewritten nor locked against writes.
-- A cut-short build leaves an INVALID index that IF NOT EXISTS would keep: drop only that one (dropping an invalid index
-- is quick). A valid one, such as one an operator built ahead of a deploy, is kept, so the server's start doesn't wait.
-- deploy-safe: only this migration builds the index, so the drop removes what a cut-short run of it left and nothing a running version has
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = 'search_documents_fold_idx' AND NOT i.indisvalid) THEN
    DROP INDEX "search_documents_fold_idx";
  END IF;
END $do$;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "search_documents_fold_idx" ON "search_documents" USING gin (to_tsvector('simple', search_fold(coalesce(title, '') || ' ' || coalesce(body, ''))));
