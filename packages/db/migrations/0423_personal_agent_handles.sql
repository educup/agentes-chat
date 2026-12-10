-- Handles in two namespaces (ADR 0283 §3): the workspace's agents among themselves, and each owner's personal agents.
-- Built concurrently, outside any transaction (`migrateInSteps`), before the old constraint goes, so agents' inserts
-- never wait on the build and a handle is never unguarded. IF NOT EXISTS: a build a cut-short run left behind is kept
-- (an invalid one is dropped first, by name, and built again).
-- deploy-safe: an invalid index left by a cut-short build, read by nothing.
DROP INDEX CONCURRENTLY IF EXISTS "agents_workspace_handle_invalid";--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = 'agents_workspace_handle' AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid) THEN
    ALTER INDEX "agents_workspace_handle" RENAME TO "agents_workspace_handle_invalid"; -- deploy-safe: an invalid index, read by nothing
  END IF;
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = 'agents_personal_handle' AND c.relnamespace = current_schema()::regnamespace AND NOT i.indisvalid) THEN
    ALTER INDEX "agents_personal_handle" RENAME TO "agents_personal_handle_invalid"; -- deploy-safe: an invalid index, read by nothing
  END IF;
END $$;--> statement-breakpoint
-- deploy-safe: what the statement before renamed, invalid, or nothing.
DROP INDEX CONCURRENTLY IF EXISTS "agents_workspace_handle_invalid";--> statement-breakpoint
-- deploy-safe: what the statement before renamed, invalid, or nothing.
DROP INDEX CONCURRENTLY IF EXISTS "agents_personal_handle_invalid";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "agents_workspace_handle" ON "agents" USING btree ("org_id","handle") WHERE "agents"."scope" = 'workspace';--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "agents_personal_handle" ON "agents" USING btree ("org_id","owner_user_id","handle") WHERE "agents"."scope" = 'personal';--> statement-breakpoint
-- deploy-safe: the running version has no personal agents, so every row is `workspace` and the index above holds what
-- this constraint held; its inserts catch either one's unique violation the same way.
ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "agents_orgId_handle_unique";--> statement-breakpoint
-- This concurrent-index migration runs outside a transaction. Validation scans the table after the
-- previous migration's ACCESS EXCLUSIVE lock has been released.
ALTER TABLE "agents" VALIDATE CONSTRAINT "agents_scope";--> statement-breakpoint
ALTER TABLE "agents" VALIDATE CONSTRAINT "agents_personal_shape";
