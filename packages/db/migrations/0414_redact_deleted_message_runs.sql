ALTER TABLE "agent_runs" ADD COLUMN "context_redacted_at" timestamp with time zone;--> statement-breakpoint
CREATE FUNCTION "redact_deleted_message_step"(step jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'pruned', true, 'toolUseId', step->'toolUseId', 'name', step->'name', 'isError', step->'isError',
    'durationMs', step->'durationMs', 'elapsedMs', step->'elapsedMs', 'messageId', step->'messageId',
    'data', jsonb_build_object('code', step->'data'->'code', 'confidential', step->'data'->'confidential',
      'outside', step->'data'->'outside')))
$$;--> statement-breakpoint
CREATE FUNCTION "agent_runs_redact_context"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.context_redacted_at IS NOT NULL THEN
    NEW.transcript := NULL;
    NEW.brain_session_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "agent_runs_redact_context" BEFORE UPDATE OF "context_redacted_at", "transcript", "brain_session_id"
  ON "agent_runs" FOR EACH ROW EXECUTE FUNCTION "agent_runs_redact_context"();--> statement-breakpoint
CREATE FUNCTION "agent_run_steps_redact_context"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE redacted timestamp with time zone;
BEGIN
  SELECT context_redacted_at INTO redacted FROM agent_runs WHERE id = NEW.run_id FOR SHARE;
  IF redacted IS NOT NULL THEN
    NEW.data := redact_deleted_message_step(NEW.data);
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "agent_run_steps_redact_context" BEFORE INSERT ON "agent_run_steps"
  FOR EACH ROW EXECUTE FUNCTION "agent_run_steps_redact_context"();
