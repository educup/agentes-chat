ALTER TABLE "agent_runs" ADD COLUMN "context_message_ids" uuid[];--> statement-breakpoint
-- Existing runs keep NULL: their earlier reads cannot be reconstructed.
ALTER TABLE "agent_runs" ALTER COLUMN "context_message_ids" SET DEFAULT '{}'::uuid[];--> statement-breakpoint
CREATE FUNCTION "run_context_has_deleted_message"(workspace uuid, sources uuid[]) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM messages m WHERE m.org_id = workspace AND m.id = ANY(sources) AND m.deleted_at IS NOT NULL
  )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "agent_runs_redact_context"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('done', 'failed', 'canceled') THEN
    RETURN NEW;
  END IF;
  IF NEW.context_redacted_at IS NULL AND
     (NEW.status IS DISTINCT FROM OLD.status OR NEW.context_message_ids IS DISTINCT FROM OLD.context_message_ids) THEN
    -- Order the finish against deletion. The deletion worker starts after the message transaction commits.
    PERFORM m.id FROM messages m WHERE m.org_id = NEW.org_id AND m.id = ANY(NEW.context_message_ids)
      ORDER BY m.id FOR SHARE;
    IF run_context_has_deleted_message(NEW.org_id, NEW.context_message_ids) THEN
      NEW.context_redacted_at := clock_timestamp();
    END IF;
  END IF;
  IF NEW.context_redacted_at IS NOT NULL THEN
    IF OLD.context_redacted_at IS NULL THEN
      UPDATE agent_run_steps SET data = redact_deleted_message_step(data) WHERE run_id = NEW.id;
    END IF;
    NEW.context_redacted_at := COALESCE(NEW.context_redacted_at, clock_timestamp());
    NEW.transcript := NULL;
    NEW.brain_session_id := NULL;
    NEW.error := CASE WHEN NEW.error ~ '^[a-z_]+(:|$)' THEN split_part(NEW.error, ':', 1) END;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "agent_runs_redact_context"
  BEFORE UPDATE OF "context_redacted_at", "context_message_ids", "status", "transcript", "brain_session_id"
  ON "agent_runs" FOR EACH ROW EXECUTE FUNCTION "agent_runs_redact_context"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "agent_run_steps_redact_context"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE redacted timestamp with time zone;
BEGIN
  -- A reply can append a step and update the same run in one transaction.
  SELECT context_redacted_at INTO redacted FROM agent_runs WHERE id = NEW.run_id FOR NO KEY UPDATE;
  IF redacted IS NOT NULL THEN
    NEW.data := redact_deleted_message_step(NEW.data);
  END IF;
  RETURN NEW;
END;
$$;
