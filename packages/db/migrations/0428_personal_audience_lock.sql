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
-- ADR 0283 §5: who reads a conversation, and a file, for the gate below. The bodies are the engine's `anchorReadersSql`
-- and `fileReadersSql`, rendered (`channelReadersFunctionSql`, `fileReadersFunctionSql`); a test fails when they drift.
CREATE OR REPLACE FUNCTION personal_channel_readers(p_org uuid, p_channel uuid) RETURNS SETOF text
  LANGUAGE sql STABLE AS $$
select ar.user_id from ((select cr.user_id from organization_members cr
  where cr.org_id = p_org and (exists (select 1 from "channels" pc where pc.id = p_channel
      and pc.kind = 'channel' and pc.visibility = 'public')
    or (exists (
    select 1 from "channel_members" rm where rm.channel_id = p_channel and rm.user_id = cr.user_id)
  or exists (select 1 from "channels" rc where rc.id = p_channel
    and ((rc.kind = 'channel' and exists (
    select 1 from organization_members pm
    where pm.org_id = rc.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))
      or (rc.kind = 'task' and exists (
  select 1 from "issues" ti where ti.conversation_channel_id = p_channel and (exists (
    select 1 from organization_members pm
    where pm.org_id = ti.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or (ti.restricted and cr.user_id = any(ti.audience_user_ids))
    or (not ti.restricted and (ti.channel_id is null
      or exists (select 1 from "channel_members" tm where tm.channel_id = ti.channel_id and tm.user_id = cr.user_id)
      or exists (select 1 from "channels" tc where tc.id = ti.channel_id and tc.visibility = 'public'
        and tc.kind = 'channel'))))))
      or (rc.kind = 'file' and exists (select 1 from "artifacts" where "artifacts"."conversation_channel_id" = rc.id
    and "artifacts"."deleted_at" is null and (("artifacts"."channel_id" is null and (("artifacts"."created_by_type" = 'person' and "artifacts"."created_by_id" = cr.user_id)
    or exists (
    select 1 from organization_members pm
    where pm.org_id = "artifacts"."org_id" and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))) or ("artifacts"."share" = 'everyone' or ("artifacts"."share" = 'people' and (cr.user_id = any("artifacts"."share_user_ids")
    or exists (
    select 1 from organization_members pm
    where pm.org_id = "artifacts"."org_id" and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or exists (select 1 from organization_member_roles sr where sr.org_id = "artifacts"."org_id" and sr.user_id = cr.user_id
      and sr.role_id = any("artifacts"."share_role_ids")))))
    or (exists (
    select 1 from "channel_members" rm where rm.channel_id = "artifacts"."channel_id" and rm.user_id = cr.user_id)
  or exists (select 1 from "channels" rc where rc.id = "artifacts"."channel_id"
    and ((rc.kind = 'channel' and exists (
    select 1 from organization_members pm
    where pm.org_id = rc.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))
      or (rc.kind = 'task' and exists (
  select 1 from "issues" ti where ti.conversation_channel_id = "artifacts"."channel_id" and (exists (
    select 1 from organization_members pm
    where pm.org_id = ti.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or (ti.restricted and cr.user_id = any(ti.audience_user_ids))
    or (not ti.restricted and (ti.channel_id is null
      or exists (select 1 from "channel_members" tm where tm.channel_id = ti.channel_id and tm.user_id = cr.user_id)
      or exists (select 1 from "channels" tc where tc.id = ti.channel_id and tc.visibility = 'public'
        and tc.kind = 'channel')))))))))
    or exists (select 1 from "channels" pc where pc.id = "artifacts"."channel_id" and pc.kind = 'channel'
      and pc.visibility = 'public')))))))))
  union select ar_r.user_id from organization_member_roles ar_r join "channels" ar_c on ar_c.id = p_channel
    where ar_r.org_id = p_org and ar_c.visibility = 'private' and cardinality(ar_c.audience_role_ids) > 0
      and ar_r.role_id = any(ar_c.audience_role_ids)) ar
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_file_readers(p_org uuid, p_artifact uuid) RETURNS SETOF text
  LANGUAGE sql STABLE AS $$
select fx.user_id from artifacts fa cross join lateral (select om.user_id from organization_members om
  where om.org_id = p_org and (fa.share = 'everyone'
    or (fa.channel_id is not null and om.user_id in (select user_id from ((select cr.user_id from organization_members cr
  where cr.org_id = p_org and (exists (select 1 from "channels" pc where pc.id = fa.channel_id
      and pc.kind = 'channel' and pc.visibility = 'public')
    or (exists (
    select 1 from "channel_members" rm where rm.channel_id = fa.channel_id and rm.user_id = cr.user_id)
  or exists (select 1 from "channels" rc where rc.id = fa.channel_id
    and ((rc.kind = 'channel' and exists (
    select 1 from organization_members pm
    where pm.org_id = rc.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))
      or (rc.kind = 'task' and exists (
  select 1 from "issues" ti where ti.conversation_channel_id = fa.channel_id and (exists (
    select 1 from organization_members pm
    where pm.org_id = ti.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or (ti.restricted and cr.user_id = any(ti.audience_user_ids))
    or (not ti.restricted and (ti.channel_id is null
      or exists (select 1 from "channel_members" tm where tm.channel_id = ti.channel_id and tm.user_id = cr.user_id)
      or exists (select 1 from "channels" tc where tc.id = ti.channel_id and tc.visibility = 'public'
        and tc.kind = 'channel'))))))
      or (rc.kind = 'file' and exists (select 1 from "artifacts" where "artifacts"."conversation_channel_id" = rc.id
    and "artifacts"."deleted_at" is null and (("artifacts"."channel_id" is null and (("artifacts"."created_by_type" = 'person' and "artifacts"."created_by_id" = cr.user_id)
    or exists (
    select 1 from organization_members pm
    where pm.org_id = "artifacts"."org_id" and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))) or ("artifacts"."share" = 'everyone' or ("artifacts"."share" = 'people' and (cr.user_id = any("artifacts"."share_user_ids")
    or exists (
    select 1 from organization_members pm
    where pm.org_id = "artifacts"."org_id" and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or exists (select 1 from organization_member_roles sr where sr.org_id = "artifacts"."org_id" and sr.user_id = cr.user_id
      and sr.role_id = any("artifacts"."share_role_ids")))))
    or (exists (
    select 1 from "channel_members" rm where rm.channel_id = "artifacts"."channel_id" and rm.user_id = cr.user_id)
  or exists (select 1 from "channels" rc where rc.id = "artifacts"."channel_id"
    and ((rc.kind = 'channel' and exists (
    select 1 from organization_members pm
    where pm.org_id = rc.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[]))))
      or (rc.kind = 'task' and exists (
  select 1 from "issues" ti where ti.conversation_channel_id = "artifacts"."channel_id" and (exists (
    select 1 from organization_members pm
    where pm.org_id = ti.org_id and pm.user_id = cr.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))
    or (ti.restricted and cr.user_id = any(ti.audience_user_ids))
    or (not ti.restricted and (ti.channel_id is null
      or exists (select 1 from "channel_members" tm where tm.channel_id = ti.channel_id and tm.user_id = cr.user_id)
      or exists (select 1 from "channels" tc where tc.id = ti.channel_id and tc.visibility = 'public'
        and tc.kind = 'channel')))))))))
    or exists (select 1 from "channels" pc where pc.id = "artifacts"."channel_id" and pc.kind = 'channel'
      and pc.visibility = 'public')))))))))
  union select ar_r.user_id from organization_member_roles ar_r join "channels" ar_c on ar_c.id = fa.channel_id
    where ar_r.org_id = p_org and ar_c.visibility = 'private' and cardinality(ar_c.audience_role_ids) > 0
      and ar_r.role_id = any(ar_c.audience_role_ids)) fr))
    or (fa.share = 'people' and om.user_id = any(fa.share_user_ids))
    or (fa.share = 'people' and exists (select 1 from organization_member_roles fr_r where fr_r.org_id = p_org
      and fr_r.user_id = om.user_id and fr_r.role_id = any(fa.share_role_ids)))
    or ((fa.share = 'people' or fa.channel_id is null) and exists (
    select 1 from organization_members pm
    where pm.org_id = p_org and pm.user_id = om.user_id
      and (pm.role = 'owner' or exists (
        select 1 from org_roles pr
        where pr.org_id = pm.org_id
          and (pr.kind = 'everyone' or pr.id in (
            select pmr.role_id from organization_member_roles pmr where pmr.org_id = pm.org_id and pmr.user_id = pm.user_id))
          and pr.permissions && array['administrator', 'administrator']::text[])))))) fx where fa.org_id = p_org and fa.id = p_artifact
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_audience_both(a text[], b text[]) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  select case when a is null then b when b is null then a else array(select k from unnest(a) k where k = any(b)) end
$$;--> statement-breakpoint
-- ADR 0283 §5: the chokepoint, verified per write. A message written or edited with words held to an audience (its own
-- `messages.audience`, the audience its run kept, or the run a statement names as editing it: `agentes.editing_run`),
-- a file version and a live document's change a held run writes: under the shared audience lock, every person who
-- reads where it goes must be in that audience, or the write fails (`personal_agent.audience_changed`). An agents' DM
-- has no person reading it. A deleted message, and an update that changes none of its words or its place, pass.
CREATE OR REPLACE FUNCTION personal_audience_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bound text[];
  editing text := nullif(current_setting('agentes.editing_run', true), '');
  writer uuid;
  outsider text;
  is_file boolean := TG_TABLE_NAME IN ('artifact_versions', 'live_doc_updates');
BEGIN
  -- `messages` is partitioned: its rows arrive under their partition's name.
  IF NOT is_file THEN
    IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND NEW.channel_id = OLD.channel_id AND NEW.audience IS NOT DISTINCT FROM OLD.audience
      AND NEW.body IS NOT DISTINCT FROM OLD.body AND NEW.meta IS NOT DISTINCT FROM OLD.meta THEN
      RETURN NEW;
    END IF;
    bound := NEW.audience;
    writer := NEW.agent_run_id;
  ELSE
    writer := NEW.run_id;
  END IF;
  IF writer IS NOT NULL THEN
    bound := personal_audience_both(bound, (SELECT r.personal_audience FROM agent_runs r WHERE r.id = writer));
  END IF;
  IF editing IS NOT NULL THEN
    bound := personal_audience_both(bound, (SELECT r.personal_audience FROM agent_runs r WHERE r.id = editing::uuid));
  END IF;
  IF bound IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('audience:' || NEW.org_id::text, 0));
  IF NOT is_file THEN
    IF EXISTS (SELECT 1 FROM channels c WHERE c.id = NEW.channel_id AND c.kind = 'dm' AND c.dm_key IS NOT NULL
        AND position('u:' IN c.dm_key) = 0) THEN
      RETURN NEW;
    END IF;
    SELECT r INTO outsider FROM personal_channel_readers(NEW.org_id, NEW.channel_id) r WHERE NOT (r = ANY(bound)) LIMIT 1;
  ELSE
    SELECT r INTO outsider FROM personal_file_readers(NEW.org_id, NEW.artifact_id) r WHERE NOT (r = ANY(bound)) LIMIT 1;
  END IF;
  IF outsider IS NOT NULL THEN
    RAISE EXCEPTION 'personal_agent.audience_changed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_audience_gate BEFORE INSERT OR UPDATE OF channel_id, audience, body, meta ON messages
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER artifact_versions_audience_gate BEFORE INSERT ON artifact_versions
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER live_doc_updates_audience_gate BEFORE INSERT ON live_doc_updates
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
-- ADR 0283 §13: a run's provenance, what it absorbed from what it read. One shape (`jsonb`, the engine's `Provenance`):
-- `audience`, the people its words may reach (narrowed: ∩). Every path that hands a run words goes through these
-- functions, so a later property (another key here, with its own column and rule) is added in them alone:
-- `run_absorb`, `run_provenance_of`, `run_provenance_of_run`, `run_provenance_combine` and `run_absorb_into`.
CREATE OR REPLACE FUNCTION run_absorb(r agent_runs, p jsonb) RETURNS agent_runs LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p ? 'audience' AND jsonb_typeof(p->'audience') = 'array' THEN
    r.personal_audience := personal_audience_both(r.personal_audience,
      array(SELECT jsonb_array_elements_text(p->'audience')));
  END IF;
  RETURN r;
END $$;--> statement-breakpoint
-- What a message carries into the run that reads it.
CREATE OR REPLACE FUNCTION run_provenance_of(m messages) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select case when m.audience is null then '{}'::jsonb else jsonb_build_object('audience', to_jsonb(m.audience)) end
$$;--> statement-breakpoint
-- What a run carries into the one that goes on from it (its transcript carried over).
CREATE OR REPLACE FUNCTION run_provenance_of_run(r agent_runs) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select case when r.personal_audience is null then '{}'::jsonb
    else jsonb_build_object('audience', to_jsonb(r.personal_audience)) end
$$;--> statement-breakpoint
-- Two provenances as one reader absorbing both keeps them (audience ∩).
CREATE OR REPLACE FUNCTION run_provenance_combine(a jsonb, b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  select case when a ? 'audience' and b ? 'audience'
    then a || b || jsonb_build_object('audience', to_jsonb(personal_audience_both(
      array(select jsonb_array_elements_text(a->'audience')), array(select jsonb_array_elements_text(b->'audience')))))
    else a || b end
$$;--> statement-breakpoint
-- Absorbs `p` into the run `p_run`: one statement, written only when it changes something.
CREATE OR REPLACE FUNCTION run_absorb_into(p_run uuid, p jsonb) RETURNS void LANGUAGE sql AS $$
  update agent_runs r set personal_audience = (run_absorb(r, p)).personal_audience
  where r.id = p_run and (run_absorb(r, p)).personal_audience is distinct from r.personal_audience
$$;--> statement-breakpoint
-- Absorbs what each of these messages carries into the run `p_run`.
CREATE OR REPLACE FUNCTION run_absorb_messages(p_run uuid, p_messages uuid[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  p jsonb := '{}'::jsonb;
  m messages;
BEGIN
  FOR m IN SELECT * FROM messages WHERE id = ANY(p_messages) LOOP
    p := run_provenance_combine(p, run_provenance_of(m));
  END LOOP;
  PERFORM run_absorb_into(p_run, p);
END $$;--> statement-breakpoint
-- Absorbs what each of these runs carries into the run `p_run` (what they produced, read; or a run going on from them).
CREATE OR REPLACE FUNCTION run_absorb_runs(p_run uuid, p_runs uuid[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  p jsonb := '{}'::jsonb;
  f agent_runs;
BEGIN
  FOR f IN SELECT * FROM agent_runs WHERE id = ANY(p_runs) AND id <> p_run LOOP
    p := run_provenance_combine(p, run_provenance_of_run(f));
  END LOOP;
  PERFORM run_absorb_into(p_run, p);
END $$;--> statement-breakpoint
-- ADR 0283 §13: a run that reads a message keeps what it carries. Every message that starts a run (its trigger) or
-- reaches a run at work (`pending_message_ids`) is absorbed in the statement that delivers it, whichever path wrote it.
CREATE OR REPLACE FUNCTION personal_run_taint() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  heard uuid[];
  m messages;
BEGIN
  IF TG_OP = 'INSERT' THEN
    heard := array_append(coalesce(NEW.pending_message_ids, '{}'::uuid[]), NEW.trigger_message_id);
  ELSE
    heard := array(SELECT x FROM unnest(NEW.pending_message_ids) x
      WHERE NOT (x = ANY(coalesce(OLD.pending_message_ids, '{}'::uuid[]))));
    IF NEW.trigger_message_id IS DISTINCT FROM OLD.trigger_message_id THEN
      heard := array_append(heard, NEW.trigger_message_id);
    END IF;
  END IF;
  FOR m IN SELECT * FROM messages WHERE id = ANY(heard) LOOP
    NEW := run_absorb(NEW, run_provenance_of(m));
  END LOOP;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agent_runs_audience_taint BEFORE INSERT OR UPDATE OF pending_message_ids, trigger_message_id ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION personal_run_taint();
