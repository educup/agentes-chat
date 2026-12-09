-- ADR 0283 §5: a personal agent's delivery takes this workspace lock exclusively (`lockAudience`), and every write
-- that may widen who reads a conversation (a member, an owner, a role and what it grants, a visibility, a consultation,
-- a task's audience, a file's sharing or its restore) takes it shared, so a reader can't be added between the delivery's audience
-- check and its insert.
CREATE OR REPLACE FUNCTION personal_audience_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('audience:' || NEW.org_id::text, 0));
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER channel_members_audience_lock BEFORE INSERT OR UPDATE ON channel_members
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER organization_members_audience_lock BEFORE INSERT OR UPDATE OF role ON organization_members
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER organization_member_roles_audience_lock BEFORE INSERT OR UPDATE ON organization_member_roles
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER channels_audience_lock BEFORE UPDATE OF visibility, audience_role_ids, kind ON channels
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER agent_consultations_audience_lock BEFORE INSERT OR UPDATE OF target_run_id ON agent_consultations
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER issues_audience_lock BEFORE UPDATE OF restricted, audience_user_ids, channel_id ON issues
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER artifacts_audience_lock BEFORE UPDATE OF share, share_user_ids, share_role_ids, channel_id, deleted_at
  ON artifacts FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
CREATE TRIGGER org_roles_audience_lock BEFORE UPDATE OF permissions ON org_roles
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();
--> statement-breakpoint
-- ADR 0283 §5: the chokepoint. A message written by a run held to an audience (`agent_runs.personal_audience`), or
-- one carrying a relayed answer's audience (`messages.audience`), and a file version or a live document's change a
-- held run writes, need the engine's audience check in the same transaction (`gateMessage`, `fileDeliveryRefusal`),
-- which leaves its mark in a transaction-local setting. Without it the write fails, so no path can skip the check.
-- What moves or shares a file is no row a run writes: those writers are enumerated in a test instead.
CREATE OR REPLACE FUNCTION personal_audience_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  held boolean := false;
  mark text;
BEGIN
  IF TG_TABLE_NAME IN ('artifact_versions', 'live_doc_updates') THEN
    IF NEW.run_id IS NULL THEN RETURN NEW; END IF;
    SELECT r.personal_audience IS NOT NULL INTO held FROM agent_runs r WHERE r.id = NEW.run_id;
    mark := 'file:' || NEW.artifact_id::text;
  ELSE
    IF NEW.agent_run_id IS NOT NULL THEN
      SELECT r.personal_audience IS NOT NULL INTO held FROM agent_runs r WHERE r.id = NEW.agent_run_id;
    END IF;
    held := coalesce(held, false) OR NEW.audience IS NOT NULL;
    mark := 'channel:' || NEW.channel_id::text;
  END IF;
  IF coalesce(held, false)
    AND position(mark IN coalesce(current_setting('agentes.audience_checked', true), '')) = 0 THEN
    RAISE EXCEPTION 'personal_agent.audience_unchecked' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_audience_gate BEFORE INSERT OR UPDATE OF channel_id, audience ON messages
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER artifact_versions_audience_gate BEFORE INSERT ON artifact_versions
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER live_doc_updates_audience_gate BEFORE INSERT ON live_doc_updates
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();
