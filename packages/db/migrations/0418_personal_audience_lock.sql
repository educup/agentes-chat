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
