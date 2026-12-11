ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "context_overflow_channels" uuid[];--> statement-breakpoint
-- deploy-safe: only this migration builds this index, so the drop clears an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "agent_runs_context_messages_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agent_runs_context_messages_idx" ON "agent_runs" USING gin ("context_message_ids");--> statement-breakpoint
-- deploy-safe: only this migration builds this index, so the drop clears an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "agent_runs_context_overflow_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agent_runs_context_overflow_idx" ON "agent_runs" USING btree ("org_id") WHERE "agent_runs"."context_overflow_channels" is not null;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "run_context_has_overflow_deletion"(
  workspace uuid, source_channels uuid[], run_created_at timestamptz, run_finished_at timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT source_channels IS NOT NULL AND EXISTS (
    SELECT 1 FROM messages m
    WHERE m.org_id = workspace AND m.deleted_at >= run_created_at
      AND m.created_at <= COALESCE(run_finished_at, now())
      AND (cardinality(source_channels) = 0 OR m.channel_id = ANY(source_channels))
  )
$$;
