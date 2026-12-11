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
  FOR EACH ROW EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
-- Forty-first round: a mail grant widens who reads what a send leaves in a mailbox (its Sent folder), which an owner's
-- send on their card checks under this lock (`mailboxOwnerAlone`).
CREATE TRIGGER agent_scopes_audience_lock BEFORE INSERT OR UPDATE ON agent_scopes
  FOR EACH ROW WHEN (NEW.scope LIKE 'mail:%') EXECUTE FUNCTION personal_audience_lock();--> statement-breakpoint
-- Twentieth round: sealing a thread (ADR 0190) changes what a held run may publish from it, as a widening write does:
-- it waits for a publication holding the lock (`proposeFromItem`) and that one for it.
CREATE TRIGGER confidential_threads_audience_lock BEFORE INSERT ON confidential_threads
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
-- ADR 0283 §5: what of a held message's meta stays in its row: an explicit allowlist of paths, each with the only
-- values it takes (a uuid, an id of letters, digits, `_` and `-`, a whole number, a boolean, a moment, who did it, or
-- one of a known set of codes). A follow-up's state and times and a `say_now` line's run, the messages it took and
-- whether it was a progress line stay (thirty-third round, R14): server readers decide by them. `notice.refs` keeps
-- its `…Id` and `…Ids` keys; `[]` is an array's elements. Every other path is dropped from
-- the row, whole branches with it (a tool's arguments, a card's text, a title, a file name, a URL), and kept only in
-- `message_held_text`. The migration's backfill uses the same function.
CREATE OR REPLACE FUNCTION held_meta_rule(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  select coalesce(
    '{"consultation.id":"uuid","threadStart.autoTitleSourceId":"uuid","agentNote.runId":"uuid","agentNote.mention":"bool","agentNote.headsUp":"bool","notice.kind":"enum:agent_note|channel_work|code_session|consult_reply|first_delivery|follow_up|github_check|github_event|hand_off|joined|left|member_joined|poll_result|proposal_result|routine_handoff|run_stopped|talker_reply|video_result|wait_result|wake_skipped|work_check_in|work_follow_up","notice.refs.*Id":"id","notice.refs.*Ids[]":"id","notice.refs.status":"enum:answered|failed|expired|canceled|done|open|withheld|stopped|live|queued","notice.refs.kind":"enum:question|note","notice.refs.state":"enum:pending|done|canceled","notice.refs.held":"enum:1","notice.refs.wake":"enum:1","notice.refs.pause":"enum:1","noInternet.cause":"enum:lent_offline|lent_stalled|ours|own","noInternet.key":"reach_key","noInternet.computerId":"uuid","noInternet.agentId":"uuid","noInternet.backAt":"ts","notice.refs.at":"ts","notice.refs.canceledAt":"ts","notice.refs.answeredAt":"ts","notice.refs.canceledBy":"actor","sayNow.runId":"uuid","sayNow.took[]":"uuid","sayNow.progress":"bool","actionCard.kind":"id","actionCard.state":"id","actionCard.forUserId":"id","actionCard.userId":"id","actionCard.runId":"uuid","actionCard.stretchId":"uuid","actionCard.routineId":"uuid","actionCard.params.action":"id","actionCard.params.draft.handle":"id","feedbackOffer.state":"id","feedbackOffer.forUserId":"id","deviceWait.waitId":"id","actionCard.waitId":"uuid","actionCard.agentId":"uuid","actionCard.source":"enum:plan|budget","actionCard.resetsAt":"ts","actionCard.agentIds[]":"uuid","actionCard.held[].agentId":"uuid","actionCard.held[].messageId":"uuid","actionCard.held[].threadId":"uuid","actionCard.held[].trigger":"id","actionCard.held[].after.threadRootId":"uuid","actionCard.held[].after.replyInThread":"bool","actionCard.reason":"id","actionCard.limit":"int","actionCard.continuedByUserId":"id","actionCard.continuedAt":"ts","usageWait.runId":"uuid","usageWait.runIds[]":"uuid","usageWait.resetsAt":"ts","usageWait.ended":"bool","usageWait.code":"id","usageWait.forUserId":"id","usageWait.canceled":"bool","usageWait.canceledAt":"ts","usageResetPublic":"bool","usagePercentPublic":"bool","noAi.agentId":"uuid","missionSuggestion.status":"id","workEnd.errorCode":"code","deviceWait.state":"enum:waiting|back|retried|stopped|moved_on|allowed|denied|gave_up|left","deviceWait.endedAt":"ts","browserHandoff.id":"uuid","browserHandoff.status":"enum:pending|active|done|failed|expired|cancelled|withdrawn","browserHandoff.controllerUserId":"id","browserHandoff.resolvedAt":"ts","browserHandoff.expiresAt":"ts","codeSuggestion.status":"id","codeSession.conversation":"id","notice.refs.heldFrom":"uuid","choiceReply.id":"uuid","blockReply.id":"uuid","notice.refs.answeredBy":"id","notice.refs.sha":"id","notice.refs.delivery":"id","workEnd.id":"uuid","workEnd.status":"enum:done|failed|canceled","workUpdate.id":"uuid","workUpdate.seq":"int","longWork.id":"uuid","longWork.auto":"bool","routine.id":"uuid","routine.runId":"uuid","producerRunIds[]":"uuid","replyTo.messageId":"uuid","handedReport.fromMessageId":"uuid","stoppedRunIds[]":"uuid","continuedRunId":"uuid","continuedFromRunId":"uuid","continuedByUserId":"id","canceled.byUserId":"id","canceled.continuedRunId":"uuid","canceled.continuedByUserId":"id","artifacts[].id":"uuid","artifacts[].version":"int","questionId":"uuid","approvalId":"uuid","bodyCode":"enum:action_approvals|confidential_removed|autonomy_digest|autonomy_loop|autonomy_proposal|issue_taken|issue_work_start|machine_access_requested|mission_auto_approved|mission_command|mission_inbox|mission_plan|mission_plan_changed|mission_review|moved_on|rule_conflict|rule_spread|work_auto_moved|work_auto_update","readOutside":"bool","confidential":"bool","pruned":"bool","bodyParams.days":"int","talker":"bool","silent":"bool","movedOn":"bool"}'::jsonb ->> p,
    case when p ~ '^notice\.refs\.[A-Za-z]+Id$' then '{"consultation.id":"uuid","threadStart.autoTitleSourceId":"uuid","agentNote.runId":"uuid","agentNote.mention":"bool","agentNote.headsUp":"bool","notice.kind":"enum:agent_note|channel_work|code_session|consult_reply|first_delivery|follow_up|github_check|github_event|hand_off|joined|left|member_joined|poll_result|proposal_result|routine_handoff|run_stopped|talker_reply|video_result|wait_result|wake_skipped|work_check_in|work_follow_up","notice.refs.*Id":"id","notice.refs.*Ids[]":"id","notice.refs.status":"enum:answered|failed|expired|canceled|done|open|withheld|stopped|live|queued","notice.refs.kind":"enum:question|note","notice.refs.state":"enum:pending|done|canceled","notice.refs.held":"enum:1","notice.refs.wake":"enum:1","notice.refs.pause":"enum:1","noInternet.cause":"enum:lent_offline|lent_stalled|ours|own","noInternet.key":"reach_key","noInternet.computerId":"uuid","noInternet.agentId":"uuid","noInternet.backAt":"ts","notice.refs.at":"ts","notice.refs.canceledAt":"ts","notice.refs.answeredAt":"ts","notice.refs.canceledBy":"actor","sayNow.runId":"uuid","sayNow.took[]":"uuid","sayNow.progress":"bool","actionCard.kind":"id","actionCard.state":"id","actionCard.forUserId":"id","actionCard.userId":"id","actionCard.runId":"uuid","actionCard.stretchId":"uuid","actionCard.routineId":"uuid","actionCard.params.action":"id","actionCard.params.draft.handle":"id","feedbackOffer.state":"id","feedbackOffer.forUserId":"id","deviceWait.waitId":"id","actionCard.waitId":"uuid","actionCard.agentId":"uuid","actionCard.source":"enum:plan|budget","actionCard.resetsAt":"ts","actionCard.agentIds[]":"uuid","actionCard.held[].agentId":"uuid","actionCard.held[].messageId":"uuid","actionCard.held[].threadId":"uuid","actionCard.held[].trigger":"id","actionCard.held[].after.threadRootId":"uuid","actionCard.held[].after.replyInThread":"bool","actionCard.reason":"id","actionCard.limit":"int","actionCard.continuedByUserId":"id","actionCard.continuedAt":"ts","usageWait.runId":"uuid","usageWait.runIds[]":"uuid","usageWait.resetsAt":"ts","usageWait.ended":"bool","usageWait.code":"id","usageWait.forUserId":"id","usageWait.canceled":"bool","usageWait.canceledAt":"ts","usageResetPublic":"bool","usagePercentPublic":"bool","noAi.agentId":"uuid","missionSuggestion.status":"id","workEnd.errorCode":"code","deviceWait.state":"enum:waiting|back|retried|stopped|moved_on|allowed|denied|gave_up|left","deviceWait.endedAt":"ts","browserHandoff.id":"uuid","browserHandoff.status":"enum:pending|active|done|failed|expired|cancelled|withdrawn","browserHandoff.controllerUserId":"id","browserHandoff.resolvedAt":"ts","browserHandoff.expiresAt":"ts","codeSuggestion.status":"id","codeSession.conversation":"id","notice.refs.heldFrom":"uuid","choiceReply.id":"uuid","blockReply.id":"uuid","notice.refs.answeredBy":"id","notice.refs.sha":"id","notice.refs.delivery":"id","workEnd.id":"uuid","workEnd.status":"enum:done|failed|canceled","workUpdate.id":"uuid","workUpdate.seq":"int","longWork.id":"uuid","longWork.auto":"bool","routine.id":"uuid","routine.runId":"uuid","producerRunIds[]":"uuid","replyTo.messageId":"uuid","handedReport.fromMessageId":"uuid","stoppedRunIds[]":"uuid","continuedRunId":"uuid","continuedFromRunId":"uuid","continuedByUserId":"id","canceled.byUserId":"id","canceled.continuedRunId":"uuid","canceled.continuedByUserId":"id","artifacts[].id":"uuid","artifacts[].version":"int","questionId":"uuid","approvalId":"uuid","bodyCode":"enum:action_approvals|confidential_removed|autonomy_digest|autonomy_loop|autonomy_proposal|issue_taken|issue_work_start|machine_access_requested|mission_auto_approved|mission_command|mission_inbox|mission_plan|mission_plan_changed|mission_review|moved_on|rule_conflict|rule_spread|work_auto_moved|work_auto_update","readOutside":"bool","confidential":"bool","pruned":"bool","bodyParams.days":"int","talker":"bool","silent":"bool","movedOn":"bool"}'::jsonb ->> 'notice.refs.*Id'
      when p ~ '^notice\.refs\.[A-Za-z]+Ids\[\]$' then '{"consultation.id":"uuid","threadStart.autoTitleSourceId":"uuid","agentNote.runId":"uuid","agentNote.mention":"bool","agentNote.headsUp":"bool","notice.kind":"enum:agent_note|channel_work|code_session|consult_reply|first_delivery|follow_up|github_check|github_event|hand_off|joined|left|member_joined|poll_result|proposal_result|routine_handoff|run_stopped|talker_reply|video_result|wait_result|wake_skipped|work_check_in|work_follow_up","notice.refs.*Id":"id","notice.refs.*Ids[]":"id","notice.refs.status":"enum:answered|failed|expired|canceled|done|open|withheld|stopped|live|queued","notice.refs.kind":"enum:question|note","notice.refs.state":"enum:pending|done|canceled","notice.refs.held":"enum:1","notice.refs.wake":"enum:1","notice.refs.pause":"enum:1","noInternet.cause":"enum:lent_offline|lent_stalled|ours|own","noInternet.key":"reach_key","noInternet.computerId":"uuid","noInternet.agentId":"uuid","noInternet.backAt":"ts","notice.refs.at":"ts","notice.refs.canceledAt":"ts","notice.refs.answeredAt":"ts","notice.refs.canceledBy":"actor","sayNow.runId":"uuid","sayNow.took[]":"uuid","sayNow.progress":"bool","actionCard.kind":"id","actionCard.state":"id","actionCard.forUserId":"id","actionCard.userId":"id","actionCard.runId":"uuid","actionCard.stretchId":"uuid","actionCard.routineId":"uuid","actionCard.params.action":"id","actionCard.params.draft.handle":"id","feedbackOffer.state":"id","feedbackOffer.forUserId":"id","deviceWait.waitId":"id","actionCard.waitId":"uuid","actionCard.agentId":"uuid","actionCard.source":"enum:plan|budget","actionCard.resetsAt":"ts","actionCard.agentIds[]":"uuid","actionCard.held[].agentId":"uuid","actionCard.held[].messageId":"uuid","actionCard.held[].threadId":"uuid","actionCard.held[].trigger":"id","actionCard.held[].after.threadRootId":"uuid","actionCard.held[].after.replyInThread":"bool","actionCard.reason":"id","actionCard.limit":"int","actionCard.continuedByUserId":"id","actionCard.continuedAt":"ts","usageWait.runId":"uuid","usageWait.runIds[]":"uuid","usageWait.resetsAt":"ts","usageWait.ended":"bool","usageWait.code":"id","usageWait.forUserId":"id","usageWait.canceled":"bool","usageWait.canceledAt":"ts","usageResetPublic":"bool","usagePercentPublic":"bool","noAi.agentId":"uuid","missionSuggestion.status":"id","workEnd.errorCode":"code","deviceWait.state":"enum:waiting|back|retried|stopped|moved_on|allowed|denied|gave_up|left","deviceWait.endedAt":"ts","browserHandoff.id":"uuid","browserHandoff.status":"enum:pending|active|done|failed|expired|cancelled|withdrawn","browserHandoff.controllerUserId":"id","browserHandoff.resolvedAt":"ts","browserHandoff.expiresAt":"ts","codeSuggestion.status":"id","codeSession.conversation":"id","notice.refs.heldFrom":"uuid","choiceReply.id":"uuid","blockReply.id":"uuid","notice.refs.answeredBy":"id","notice.refs.sha":"id","notice.refs.delivery":"id","workEnd.id":"uuid","workEnd.status":"enum:done|failed|canceled","workUpdate.id":"uuid","workUpdate.seq":"int","longWork.id":"uuid","longWork.auto":"bool","routine.id":"uuid","routine.runId":"uuid","producerRunIds[]":"uuid","replyTo.messageId":"uuid","handedReport.fromMessageId":"uuid","stoppedRunIds[]":"uuid","continuedRunId":"uuid","continuedFromRunId":"uuid","continuedByUserId":"id","canceled.byUserId":"id","canceled.continuedRunId":"uuid","canceled.continuedByUserId":"id","artifacts[].id":"uuid","artifacts[].version":"int","questionId":"uuid","approvalId":"uuid","bodyCode":"enum:action_approvals|confidential_removed|autonomy_digest|autonomy_loop|autonomy_proposal|issue_taken|issue_work_start|machine_access_requested|mission_auto_approved|mission_command|mission_inbox|mission_plan|mission_plan_changed|mission_review|moved_on|rule_conflict|rule_spread|work_auto_moved|work_auto_update","readOutside":"bool","confidential":"bool","pruned":"bool","bodyParams.days":"int","talker":"bool","silent":"bool","movedOn":"bool"}'::jsonb ->> 'notice.refs.*Ids[]' end)
$$;--> statement-breakpoint
-- A held message's meta key set again from its row (thirty-third and thirty-ninth rounds, R14): merged three ways, key
-- by key, the row's values winning. A key the row's old value had and its new one lacks was removed by the writer, and
-- goes from what is held too; a key only the held copy has (free text the row never carried) stays.
CREATE OR REPLACE FUNCTION held_meta_merge(held jsonb, old_row jsonb, new_row jsonb) RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  out jsonb;
  k text;
BEGIN
  IF coalesce(jsonb_typeof(held), '') <> 'object' OR coalesce(jsonb_typeof(new_row), '') <> 'object' THEN
    RETURN new_row;
  END IF;
  out := held;
  IF jsonb_typeof(old_row) = 'object' THEN
    FOR k IN SELECT jsonb_object_keys(old_row) LOOP
      IF NOT new_row ? k THEN out := out - k; END IF;
    END LOOP;
  END IF;
  FOR k IN SELECT jsonb_object_keys(new_row) LOOP
    out := out || jsonb_build_object(k, held_meta_merge(held -> k, old_row -> k, new_row -> k));
  END LOOP;
  RETURN out;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION held_meta_redacted(m jsonb, path text DEFAULT '') RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  out jsonb;
  k text;
  v jsonb;
  kept jsonb;
  rule text;
  s text;
BEGIN
  IF m IS NULL THEN RETURN NULL; END IF;
  CASE jsonb_typeof(m)
    WHEN 'object' THEN
      out := '{}'::jsonb;
      FOR k, v IN SELECT * FROM jsonb_each(m) LOOP
        kept := held_meta_redacted(v, CASE WHEN path = '' THEN k ELSE path || '.' || k END);
        IF kept IS NOT NULL THEN out := out || jsonb_build_object(k, kept); END IF;
      END LOOP;
      -- A branch with nothing allowed in it goes whole; the row's own meta stays an object.
      IF out = '{}'::jsonb AND path <> '' THEN RETURN NULL; END IF;
      RETURN out;
    WHEN 'array' THEN
      out := coalesce((SELECT jsonb_agg(x) FROM (SELECT held_meta_redacted(e, path || '[]') x
        FROM jsonb_array_elements(m) e) a WHERE x IS NOT NULL), '[]'::jsonb);
      RETURN CASE WHEN out = '[]'::jsonb THEN NULL ELSE out END;
    ELSE
      rule := held_meta_rule(path);
      IF rule IS NULL THEN RETURN NULL; END IF;
      -- An allowlisted path's null carries no words (a stretch card's held entry with no thread), thirty-seventh round.
      IF jsonb_typeof(m) = 'null' THEN RETURN m; END IF;
      s := m #>> '{}';
      IF rule = 'bool' THEN RETURN CASE WHEN jsonb_typeof(m) = 'boolean' THEN m END; END IF;
      IF rule = 'int' THEN RETURN CASE WHEN jsonb_typeof(m) = 'number' AND s ~ '^[0-9]{1,9}$' THEN m END; END IF;
      IF jsonb_typeof(m) <> 'string' THEN RETURN NULL; END IF;
      IF rule = 'uuid' THEN
        RETURN CASE WHEN s ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN m END;
      END IF;
      IF rule = 'id' THEN RETURN CASE WHEN s ~ '^[A-Za-z0-9_-]{1,64}$' THEN m END; END IF;
      -- A typed code, dotted (`run.too_many_tool_calls`), thirty-ninth round.
      IF rule = 'code' THEN RETURN CASE WHEN s ~ '^[a-z0-9_]+(\.[a-z0-9_]+)*$' AND length(s) <= 64 THEN m END; END IF;
      -- A moment (ISO 8601, as `toISOString` writes it) and who did something (a person's id, `agent:` and a uuid).
      IF rule = 'ts' THEN
        RETURN CASE WHEN s ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
          THEN m END;
      END IF;
      IF rule = 'actor' THEN
        RETURN CASE WHEN s ~ '^(agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{1,64})$'
          THEN m END;
      END IF;
      -- A no-internet outage's key (`keyOf` in agents-reach.ts): its family, the computer and when it began.
      IF rule = 'reach_key' THEN
        RETURN CASE WHEN s ~ '^(lent|ours|own):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
          THEN m END;
      END IF;
      IF rule LIKE 'enum:%' THEN RETURN CASE WHEN s = ANY (string_to_array(substr(rule, 6), '|')) THEN m END; END IF;
      RETURN NULL;
  END CASE;
END $$;--> statement-breakpoint
-- ADR 0283 §5: the chokepoint, verified per write, and the default-deny store. A message written or edited with words
-- held to an audience (its own `messages.audience`, the audience its run kept, or the run a statement names as editing
-- it: `agentes.editing_run`), a file version and a live document's change a held run writes: under the shared audience
-- lock, every person who reads where it goes must be in that audience, or the write fails
-- (`personal_agent.audience_changed`). An agents' DM has no person reading it. A held message then keeps its effective
-- audience (the bound: never null, never wider) and none of its words: its body and meta go to `message_held_text`, its
-- row keeps an empty body and its meta with free text blanked (`held_meta_redacted`), so only the readers that ask
-- for held words get them. A deleted message, and an update that changes none of its words or its place, pass.
-- Whose words a message is and whose reach it carries (thirty-seventh to forty-third rounds): the meta paths no update
-- may change (`personal_audience_gate`), and what a writer that blanks a message keeps of them (`meta_provenance_part`,
-- the confidential prune). One list, forty-fifth round.
CREATE OR REPLACE FUNCTION meta_fixed_paths() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  select '{sayNow.runId,notice.kind,notice.refs.runId,notice.refs.wake,notice.refs.heldFrom,choiceReply.id,blockReply.id}'::text[]
$$;--> statement-breakpoint
-- Of a message's meta, only those paths and the runs it names (`producerRunIds`), as they are: what may never go.
CREATE OR REPLACE FUNCTION meta_provenance_part(m jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  out jsonb := '{}'::jsonb;
  fp text;
  p text[];
  i int;
BEGIN
  IF coalesce(jsonb_typeof(m), '') <> 'object' THEN RETURN out; END IF;
  FOREACH fp IN ARRAY meta_fixed_paths() || '{producerRunIds}'::text[] LOOP
    p := string_to_array(fp, '.');
    IF m #> p IS NOT NULL THEN
      FOR i IN 1 .. cardinality(p) - 1 LOOP
        IF jsonb_typeof(out #> p[1:i]) IS DISTINCT FROM 'object' THEN out := jsonb_set(out, p[1:i], '{}'::jsonb); END IF;
      END LOOP;
      out := jsonb_set(out, p, m #> p);
    END IF;
  END LOOP;
  RETURN out;
END $$;--> statement-breakpoint
-- What the confidential prune leaves of a message (ADR 0190, forty-seventh round): its body and its meta, exactly, as
-- one definition the prune writes from (`confidential-prune.ts`) and the gate recognises (`personal_audience_gate`).
-- No words: the stub, the removed code and its days, the fixed sentence, and whose words it was (`meta_provenance_part`).
CREATE OR REPLACE FUNCTION confidential_stub() RETURNS text LANGUAGE sql IMMUTABLE AS $$
  select '[confidential: readable only in its own thread]'::text
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION confidential_removed_meta(m jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  select '{"confidential":true,"pruned":true,"bodyCode":"confidential_removed","bodyParams":{"days":60},"sealedBody":"Removed: confidential text is kept for 60 days."}'::jsonb
    || meta_provenance_part(m)
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_audience_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bound text[];
  editing text := nullif(current_setting('agentes.editing_run', true), '');
  writer uuid;
  outsider text;
  is_file boolean := TG_TABLE_NAME IN ('artifact_versions', 'live_doc_updates', 'live_assets');
  kept message_held_text;
  full_body text;
  full_meta jsonb;
  k text;
BEGIN
  -- `messages` is partitioned: its rows arrive under their partition's name.
  IF NOT is_file THEN
    IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
    -- Whose words a message is (`runOfHeld`: a `say_now` line's run, a notice's kind, run and wake) is fixed as it is
    -- written (thirty-seventh round): the unreached exception reads them, so no update may change them.
    -- Forty-first round: whose reach it carries (`run_provenance_of`) too; the paths are `meta_fixed_paths`, the one
    -- list (forty-fifth round). The runs whose words it carries (`producerRunIds`, R19) are only ever added to.
    IF TG_OP = 'UPDATE' AND (
        EXISTS (SELECT 1 FROM unnest(meta_fixed_paths()) fp
          WHERE (OLD.meta #> string_to_array(fp, '.')) IS DISTINCT FROM (NEW.meta #> string_to_array(fp, '.')))
        OR NOT (coalesce(NEW.meta -> 'producerRunIds', '[]'::jsonb) @> coalesce(OLD.meta -> 'producerRunIds', '[]'::jsonb))) THEN
      RAISE EXCEPTION 'message.meta_immutable' USING ERRCODE = 'P0001';
    END IF;
    -- A stored audience is never removed nor widened: a held message stays held, to the same people or fewer.
    IF TG_OP = 'UPDATE' AND OLD.audience IS NOT NULL AND (NEW.audience IS NULL
        OR EXISTS (SELECT 1 FROM unnest(NEW.audience) x WHERE NOT (x = ANY(OLD.audience)))) THEN
      RAISE EXCEPTION 'personal_agent.audience_kept' USING ERRCODE = 'P0001';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.channel_id = OLD.channel_id AND NEW.audience IS NOT DISTINCT FROM OLD.audience
      AND NEW.body IS NOT DISTINCT FROM OLD.body AND NEW.meta IS NOT DISTINCT FROM OLD.meta THEN
      RETURN NEW;
    END IF;
    -- A message becomes pruned only by the prune's own write (fifty-first round): exactly its stub and its removed meta
    -- over its own provenance, in its place, thread, run and audience. Any other write marking it pruned would keep its
    -- words (a sealed body, what is held) forever, the prune passing it by.
    IF coalesce(NEW.meta ->> 'pruned', '') = 'true'
      AND (TG_OP = 'INSERT' OR (coalesce(OLD.meta ->> 'pruned', '') <> 'true' AND NOT (
        NEW.channel_id = OLD.channel_id AND NEW.thread_id IS NOT DISTINCT FROM OLD.thread_id
        AND NEW.agent_run_id IS NOT DISTINCT FROM OLD.agent_run_id AND NEW.audience IS NOT DISTINCT FROM OLD.audience
        AND NEW.body = confidential_stub() AND NEW.meta = confidential_removed_meta(OLD.meta)))) THEN
      RAISE EXCEPTION 'message.pruned_by_prune_only' USING ERRCODE = 'P0001';
    END IF;
    -- A pruned message stays pruned (ADR 0190, forty-ninth round): a card's state written after the prune (a live
    -- hand-over synced) keeps only what the allowlist keeps, its body stays the stub, and what is held for it is never
    -- written again. No words come back, held or not.
    IF TG_OP = 'UPDATE' AND coalesce(OLD.meta ->> 'pruned', '') = 'true' THEN
      NEW.body := OLD.body;
      -- What says it was pruned is the prune's, never the writer's (fifty-first round).
      NEW.meta := held_meta_redacted(coalesce(NEW.meta, '{}'::jsonb)) || meta_provenance_part(OLD.meta)
        || jsonb_strip_nulls(jsonb_build_object('confidential', OLD.meta -> 'confidential', 'bodyCode',
          OLD.meta -> 'bodyCode', 'bodyParams', OLD.meta -> 'bodyParams'))
        || jsonb_build_object('pruned', true)
        || CASE WHEN OLD.meta ? 'sealedBody' THEN jsonb_build_object('sealedBody', OLD.meta -> 'sealedBody')
          ELSE '{}'::jsonb END;
      RETURN NEW;
    END IF;
    -- A held message the confidential prune blanks (ADR 0190, forty-seventh round): exactly its stub and its removed
    -- meta over its own provenance (`confidential_removed_meta`), in its place and to its audience. It only takes words
    -- away, so nobody's reading is checked (one who joined since, a run whose audience narrowed), and what is held is
    -- replaced whole, never merged: no word of it is left anywhere.
    IF TG_OP = 'UPDATE' AND OLD.audience IS NOT NULL AND NEW.channel_id = OLD.channel_id
      AND NEW.thread_id IS NOT DISTINCT FROM OLD.thread_id AND NEW.agent_run_id IS NOT DISTINCT FROM OLD.agent_run_id
      AND NEW.audience IS NOT DISTINCT FROM OLD.audience AND NEW.body = confidential_stub()
      AND NEW.meta = confidential_removed_meta(OLD.meta) THEN
      INSERT INTO message_held_text (message_id, org_id, body, meta, updated_at)
        VALUES (NEW.id, NEW.org_id, NEW.body, NEW.meta, now())
        ON CONFLICT (message_id) DO UPDATE SET body = excluded.body, meta = excluded.meta, updated_at = excluded.updated_at;
      NEW.body := '';
      NEW.meta := held_meta_redacted(NEW.meta);
      RETURN NEW;
    END IF;
    -- A held message's state changed and nothing else (thirty-fifth round, R16): same place, body and audience, and a
    -- meta that is all allowlisted (a follow-up settled, a card decided). It carries no new words, so it needs no
    -- reader check, and someone who joined since doesn't stop it: merged into what is held, the row keeping its part.
    IF TG_OP = 'UPDATE' AND OLD.audience IS NOT NULL AND NEW.channel_id = OLD.channel_id
      AND NEW.audience IS NOT DISTINCT FROM OLD.audience AND NEW.body IS NOT DISTINCT FROM OLD.body
      AND held_meta_redacted(coalesce(NEW.meta, '{}'::jsonb)) IS NOT DISTINCT FROM coalesce(NEW.meta, '{}'::jsonb) THEN
      SELECT * INTO kept FROM message_held_text WHERE message_id = NEW.id;
      full_meta := coalesce(kept.meta, OLD.meta, '{}'::jsonb);
      FOR k IN SELECT jsonb_object_keys(coalesce(OLD.meta, '{}'::jsonb))
          UNION SELECT jsonb_object_keys(coalesce(NEW.meta, '{}'::jsonb)) LOOP
        IF (NEW.meta -> k) IS DISTINCT FROM (OLD.meta -> k) THEN
          full_meta := CASE WHEN NEW.meta ? k
            THEN full_meta || jsonb_build_object(k, held_meta_merge(full_meta -> k, OLD.meta -> k, NEW.meta -> k)) ELSE full_meta - k END;
        END IF;
      END LOOP;
      IF kept.message_id IS NOT NULL THEN
        UPDATE message_held_text SET meta = full_meta, updated_at = now() WHERE message_id = NEW.id;
      END IF;
      NEW.meta := held_meta_redacted(full_meta);
      RETURN NEW;
    END IF;
    -- Fifteenth round (capability parity): an unreached personal run's question or note to a workspace agent goes
    -- unheld, its words being its own conversation's and the workspace's. Only the one consultation message its writer
    -- named for this transaction (`agentes.unheld_consultation`), by a personal agent's run that reached nothing, in the
    -- agents' DM it shares with a workspace agent. Every other write by a held run keeps its audience.
    -- The setting names `<consultation id>|<target agent id>`: the writer's agent and that workspace agent must be the
    -- two sides of the DM, and the run must keep an audience and have reached nothing.
    IF TG_OP = 'INSERT' AND NEW.audience IS NULL AND NEW.agent_run_id IS NOT NULL
      AND NEW.meta->'consultation'->>'id'
        = split_part(coalesce(current_setting('agentes.unheld_consultation', true), ''), '|', 1)
      AND EXISTS (SELECT 1 FROM agent_runs r JOIN agents a ON a.org_id = r.org_id AND a.id = r.agent_id
          JOIN agents w ON w.org_id = r.org_id AND w.scope = 'workspace'
            AND w.id::text = split_part(current_setting('agentes.unheld_consultation', true), '|', 2)
          JOIN channels c ON c.id = NEW.channel_id AND c.org_id = r.org_id
        WHERE r.id = NEW.agent_run_id AND a.scope = 'personal' AND NOT r.personal_reached
          AND r.personal_audience IS NOT NULL
          AND c.kind = 'dm' AND c.dm_key IS NOT NULL AND position('u:' IN c.dm_key) = 0
          AND c.dm_key IN ('a:' || a.id::text || '|a:' || w.id::text, 'a:' || w.id::text || '|a:' || a.id::text)) THEN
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
  IF is_file THEN
    SELECT r INTO outsider FROM personal_file_readers(NEW.org_id, NEW.artifact_id) r WHERE NOT (r = ANY(bound)) LIMIT 1;
    IF outsider IS NOT NULL THEN
      RAISE EXCEPTION 'personal_agent.audience_changed' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  -- A message already held, its meta updated where it is (thirty-fifth round, R16): what it now carries stays held to
  -- the readers it was checked for, or fewer (`bound`), so someone who joined since reads none of it and doesn't stop it
  -- (a card decided, a question answered, a line settled). A new message, one moved, or one whose words (its body) are
  -- rewritten is checked against who reads where it goes (round 4).
  IF NOT (TG_OP = 'UPDATE' AND OLD.audience IS NOT NULL AND NEW.channel_id = OLD.channel_id
      AND NEW.body IS NOT DISTINCT FROM OLD.body)
    AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.id = NEW.channel_id AND c.kind = 'dm' AND c.dm_key IS NOT NULL
      AND position('u:' IN c.dm_key) = 0) THEN
    SELECT r INTO outsider FROM personal_channel_readers(NEW.org_id, NEW.channel_id) r WHERE NOT (r = ANY(bound)) LIMIT 1;
    IF outsider IS NOT NULL THEN
      RAISE EXCEPTION 'personal_agent.audience_changed' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  NEW.audience := bound;
  -- Its words, out of band. An edit keeps what it didn't change: the body unless rewritten, each top-level meta key
  -- unless set or removed.
  SELECT * INTO kept FROM message_held_text WHERE message_id = NEW.id;
  IF TG_OP = 'INSERT' THEN
    full_body := NEW.body;
    full_meta := coalesce(NEW.meta, '{}'::jsonb);
  ELSE
    full_body := CASE WHEN NEW.body IS DISTINCT FROM OLD.body AND NEW.body <> '' THEN NEW.body
      ELSE coalesce(kept.body, OLD.body) END;
    full_meta := coalesce(kept.meta, OLD.meta, '{}'::jsonb);
    FOR k IN SELECT jsonb_object_keys(coalesce(OLD.meta, '{}'::jsonb))
        UNION SELECT jsonb_object_keys(coalesce(NEW.meta, '{}'::jsonb)) LOOP
      -- Set from the row, whose meta is the allowlisted part (a follow-up's state, say): merged into what is held, so
      -- the words it left out of the row stay (thirty-third round, R14).
      IF (NEW.meta -> k) IS DISTINCT FROM (OLD.meta -> k) THEN
        full_meta := CASE WHEN NEW.meta ? k
          THEN full_meta || jsonb_build_object(k, held_meta_merge(full_meta -> k, OLD.meta -> k, NEW.meta -> k)) ELSE full_meta - k END;
      END IF;
    END LOOP;
  END IF;
  -- Words added to a held post (a routine's report of the day, `heldAppend`): appended to its held body in this write,
  -- within `heldAppendMax`, never rebuilt from the row's empty body.
  IF full_meta ? 'heldAppend' THEN
    full_body := concat_ws(E'\n\n', nullif(full_body, ''), full_meta ->> 'heldAppend');
    IF full_meta ? 'heldAppendMax' AND length(full_body) > (full_meta ->> 'heldAppendMax')::int THEN
      RAISE EXCEPTION 'personal_agent.held_too_long' USING ERRCODE = 'P0001';
    END IF;
    full_meta := full_meta - 'heldAppend' - 'heldAppendMax';
  END IF;
  INSERT INTO message_held_text (message_id, org_id, body, meta, updated_at)
    VALUES (NEW.id, NEW.org_id, full_body, full_meta, now())
    ON CONFLICT (message_id) DO UPDATE SET body = excluded.body, meta = excluded.meta, updated_at = excluded.updated_at;
  NEW.body := '';
  NEW.meta := held_meta_redacted(full_meta);
  RETURN NEW;
END $$;--> statement-breakpoint
-- Rows written before this migration with words held to an audience: their words move out of band too.
INSERT INTO message_held_text (message_id, org_id, body, meta)
  SELECT m.id, m.org_id, m.body, m.meta FROM messages m WHERE m.audience IS NOT NULL
  ON CONFLICT (message_id) DO NOTHING;--> statement-breakpoint
UPDATE messages SET body = '', meta = held_meta_redacted(meta) WHERE audience IS NOT NULL;--> statement-breakpoint
CREATE TRIGGER messages_audience_gate BEFORE INSERT OR UPDATE OF channel_id, audience, body, meta ON messages
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER artifact_versions_audience_gate BEFORE INSERT ON artifact_versions
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
CREATE TRIGGER live_doc_updates_audience_gate BEFORE INSERT ON live_doc_updates
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
-- Fifteenth round: a held run's picture, font or screen stored for a file is checked as its versions are.
CREATE TRIGGER live_assets_audience_gate BEFORE INSERT ON live_assets
  FOR EACH ROW EXECUTE FUNCTION personal_audience_gate();--> statement-breakpoint
-- Fifteenth round: a run that reaches something private holds every file it wrote into, which then has no search
-- document nor embedding (`registerDocumentBuilder("file")` builds none): the ones already indexed go as it is marked.
CREATE OR REPLACE FUNCTION personal_reached_unindex() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM search_documents d WHERE d.org_id = NEW.org_id AND d.kind = 'file' AND d.source_id IN (
    SELECT v.artifact_id FROM artifact_versions v WHERE v.run_id = NEW.id
    UNION SELECT u.artifact_id FROM live_doc_updates u WHERE u.run_id = NEW.id
    UNION SELECT l.artifact_id FROM live_docs l WHERE NEW.id = ANY(l.folded_run_ids)
    UNION SELECT a.artifact_id FROM live_assets a WHERE a.run_id = NEW.id);
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agent_runs_reached_unindex AFTER UPDATE OF personal_reached ON agent_runs
  FOR EACH ROW WHEN (NEW.personal_reached AND NOT OLD.personal_reached)
  EXECUTE FUNCTION personal_reached_unindex();--> statement-breakpoint
-- Sixteenth round: a file that gains a producer that reached something (a version, a live change, a stored picture,
-- font or screen, or a run a compaction or a copy folds in) loses its search document there and then.
CREATE OR REPLACE FUNCTION personal_file_unindex() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  gained uuid[];
BEGIN
  IF TG_TABLE_NAME = 'live_docs' THEN
    gained := array(SELECT x FROM unnest(coalesce(NEW.folded_run_ids, '{}'::uuid[])) x
      WHERE NOT (x = ANY(coalesce(OLD.folded_run_ids, '{}'::uuid[]))));
  ELSE
    gained := CASE WHEN NEW.run_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[NEW.run_id] END;
  END IF;
  IF EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ANY(gained) AND r.personal_reached) THEN
    DELETE FROM search_documents d WHERE d.org_id = NEW.org_id AND d.kind = 'file' AND d.source_id = NEW.artifact_id;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER artifact_versions_reached_unindex AFTER INSERT ON artifact_versions
  FOR EACH ROW EXECUTE FUNCTION personal_file_unindex();--> statement-breakpoint
CREATE TRIGGER live_doc_updates_reached_unindex AFTER INSERT ON live_doc_updates
  FOR EACH ROW EXECUTE FUNCTION personal_file_unindex();--> statement-breakpoint
CREATE TRIGGER live_assets_reached_unindex AFTER INSERT ON live_assets
  FOR EACH ROW EXECUTE FUNCTION personal_file_unindex();--> statement-breakpoint
CREATE TRIGGER live_docs_reached_unindex AFTER UPDATE OF folded_run_ids ON live_docs
  FOR EACH ROW EXECUTE FUNCTION personal_file_unindex();--> statement-breakpoint
-- Nineteenth round: what the asking run had reached when it asked, kept with the consultation as it is written (the
-- asker's row read in the inserting transaction, after the audience lock its writers take first).
CREATE OR REPLACE FUNCTION personal_consultation_asker_reached() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.asker_reached := coalesce((SELECT r.personal_reached FROM agent_runs r WHERE r.id = NEW.asker_run_id), false);
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agent_consultations_asker_reached BEFORE INSERT ON agent_consultations
  FOR EACH ROW EXECUTE FUNCTION personal_consultation_asker_reached();--> statement-breakpoint
-- A message gone for good takes its held words with it.
CREATE OR REPLACE FUNCTION personal_held_text_drop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM message_held_text WHERE message_id = OLD.id;
  RETURN OLD;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_held_text_drop AFTER DELETE ON messages
  FOR EACH ROW EXECUTE FUNCTION personal_held_text_drop();--> statement-breakpoint
-- A message deleted in place (its row kept as a tombstone, ADR 0292's deletion) takes its held words with it too: what
-- was kept out of band is gone with the words the row had.
CREATE OR REPLACE FUNCTION personal_held_text_drop_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM message_held_text WHERE message_id = NEW.id;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_held_text_deleted AFTER UPDATE OF deleted_at ON messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  EXECUTE FUNCTION personal_held_text_drop_deleted();--> statement-breakpoint
-- ADR 0283 §13: a run's provenance, what it absorbed from what it read. One shape (`jsonb`, the engine's `Provenance`):
-- `audience`, the people its words may reach (narrowed: ∩). Every path that hands a run words goes through these
-- functions, so a later property (another key here, with its own column and rule) is added in them alone:
-- `run_absorb`, `run_provenance_of`, `run_provenance_of_run`, `run_provenance_combine` and `run_absorb_into`.
CREATE OR REPLACE FUNCTION run_absorb(r agent_runs, p jsonb) RETURNS agent_runs LANGUAGE plpgsql STABLE AS $$
DECLARE
  narrowed text[];
BEGIN
  IF (p ? 'audience' AND jsonb_typeof(p->'audience') = 'array') OR p ? 'reached' THEN
    -- Only a personal agent's run is held (twelfth round): a workspace agent's takes nothing in, and its readers
    -- (`admitHeld`, `readAsRun`) never give it held words.
    IF NOT EXISTS (SELECT 1 FROM agents a WHERE a.org_id = r.org_id AND a.id = r.agent_id AND a.scope = 'personal') THEN
      RETURN r;
    END IF;
  END IF;
  -- It reached something private from elsewhere (fourteenth round): what it carries from a run or a message that had.
  IF (p->>'reached')::boolean IS TRUE THEN
    r.personal_reached := true;
  END IF;
  IF p ? 'audience' AND jsonb_typeof(p->'audience') = 'array' THEN
    narrowed := personal_audience_both(r.personal_audience, array(SELECT jsonb_array_elements_text(p->'audience')));
    -- An audience it already kept, narrowed: it took in words held to fewer people than it answers.
    IF r.personal_audience IS NOT NULL AND cardinality(narrowed) < cardinality(r.personal_audience) THEN
      r.personal_reached := true;
    END IF;
    r.personal_audience := narrowed;
  END IF;
  RETURN r;
END $$;--> statement-breakpoint
-- The runs that produced a file (forty-first round, one definition for every reader, `fileProducersSql` in the
-- engine): its versions, its live document's changes, the ones a compaction folded or a copy carried
-- (`live_docs.folded_run_ids`), and the runs that stored its pictures, fonts and screens (`live_assets`).
CREATE OR REPLACE FUNCTION file_producers(a uuid) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  select v.run_id from artifact_versions v where v.artifact_id = a and v.run_id is not null
  union select u.run_id from live_doc_updates u where u.artifact_id = a and u.run_id is not null
  union select unnest(d.folded_run_ids) from live_docs d where d.artifact_id = a
  union select s.run_id from live_assets s where s.artifact_id = a and s.run_id is not null
$$;--> statement-breakpoint
-- What a message carries into the run that reads it.
CREATE OR REPLACE FUNCTION run_provenance_of(m messages) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select (case when m.audience is null then '{}'::jsonb else jsonb_build_object('audience', to_jsonb(m.audience)) end)
    || (case when exists (select 1 from agent_runs pr where pr.id = m.agent_run_id and pr.personal_reached)
      -- Sixteenth round: a relayed answer or a notice about a consultation (an answer, a hand-back, a late answer, a
      -- withheld outcome, a hand-off's trace) carries what the runs of that consultation reached, whoever wrote it.
      -- Eighteenth and nineteenth rounds: an answer (a relay, a notice other than a hand-off's trace) carries its
      -- answering run's reach; every notice quotes the question, so it carries what the asker had reached when it asked
      -- (`asker_reached`); the question itself is its asker's words (`agent_run_id` above).
      or exists (select 1 from agent_consultations q left join agent_runs pr on pr.id = q.target_run_id
        where q.org_id = m.org_id
          and ((m.meta->'consultation'->>'id' = q.id::text and m.agent_run_id is distinct from q.asker_run_id
              and pr.personal_reached)
            or (m.meta->'notice'->'refs'->>'consultationId' = q.id::text and (q.asker_reached
              or (coalesce(m.meta->'notice'->>'kind', '') <> 'hand_off' and pr.personal_reached)))))
      -- Thirty-ninth round: words moved out of a reached run's conversation to its owner's DM carry its reach: a notice
      -- held from that run (`notice.refs.heldFrom`: a poll's result, a wiki page's), and an answer to a card a reached
      -- run made (`choiceReply.id`, `blockReply.id`: it copies the card's questions and labels).
      -- Forty-first round: so does every line written for a run with its words (`forRunId`, no `agent_run_id`): a
      -- `say_now` line (`sayNow.runId`) and every notice written for a run (`notice.refs.heldFrom`, stamped by each
      -- writer: a poll's result in place, a follow-up, a proposal's or a hand-back's outcome).
      or exists (select 1 from agent_runs hr where hr.personal_reached
        and hr.id::text in (m.meta->'notice'->'refs'->>'heldFrom', m.meta->'sayNow'->>'runId'))
      -- Forty-third round (R19): any other message carrying words runs produced names them (`producerRunIds`): a
      -- routine's report and the runs that added to it, a device-wait card's note.
      or exists (select 1 from agent_runs pr2 where pr2.personal_reached and pr2.id::text in (
        select jsonb_array_elements_text(case when jsonb_typeof(m.meta->'producerRunIds') = 'array'
          then m.meta->'producerRunIds' else '[]'::jsonb end)))
      or exists (select 1 from agent_runs fr where fr.personal_reached and fr.id in (select fp from file_producers(
        case when coalesce(m.meta->'choiceReply'->>'id', m.meta->'blockReply'->>'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then coalesce(m.meta->'choiceReply'->>'id', m.meta->'blockReply'->>'id')::uuid end) fp))
      then '{"reached": true}'::jsonb else '{}'::jsonb end)
$$;--> statement-breakpoint
-- What a run carries into the one that goes on from it (its transcript carried over).
CREATE OR REPLACE FUNCTION run_provenance_of_run(r agent_runs) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select (case when r.personal_audience is null then '{}'::jsonb
    else jsonb_build_object('audience', to_jsonb(r.personal_audience)) end)
    || (case when r.personal_reached then '{"reached": true}'::jsonb else '{}'::jsonb end)
$$;--> statement-breakpoint
-- Two provenances as one reader absorbing both keeps them (audience ∩).
CREATE OR REPLACE FUNCTION run_provenance_combine(a jsonb, b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  select (case when a ? 'audience' and b ? 'audience'
    then a || b || jsonb_build_object('audience', to_jsonb(personal_audience_both(
      array(select jsonb_array_elements_text(a->'audience')), array(select jsonb_array_elements_text(b->'audience')))))
    else a || b end)
    || (case when (a->>'reached')::boolean is true or (b->>'reached')::boolean is true
      then '{"reached": true}'::jsonb else '{}'::jsonb end)
$$;--> statement-breakpoint
-- Absorbs `p` into the run `p_run`: one statement, written only when it changes something.
CREATE OR REPLACE FUNCTION run_absorb_into(p_run uuid, p jsonb) RETURNS void LANGUAGE sql AS $$
  update agent_runs r set personal_audience = (run_absorb(r, p)).personal_audience,
    personal_reached = (run_absorb(r, p)).personal_reached
  where r.id = p_run and ((run_absorb(r, p)).personal_audience is distinct from r.personal_audience
    or (run_absorb(r, p)).personal_reached is distinct from r.personal_reached)
$$;--> statement-breakpoint
-- ADR 0283 §13 (eighteenth round): the conversation run `p_run` works in, as the engine reads it (`anchorsOfRun`,
-- `noticeDestination`): a routine's room is its report's destination (`routineBrief.deliverTo`). `thread_id`: its
-- thread, null at a channel's top level outside an agents' DM; `in_agents_dm`: whether that channel is a DM between agents.
CREATE OR REPLACE FUNCTION run_conversation(p_run uuid, OUT channel_id uuid, OUT thread_id uuid, OUT in_agents_dm boolean)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  p agent_runs;
  c channels;
  dest jsonb;
BEGIN
  SELECT * INTO p FROM agent_runs WHERE id = p_run;
  IF p.id IS NULL THEN RETURN; END IF;
  SELECT * INTO c FROM channels WHERE id = p.channel_id;
  -- Nineteenth round: as `noticeDestination` reads it: a whole brief (`routineBriefOf`), and never for a confidential
  -- thread, whose words stay in it.
  IF c.dm_key LIKE 'routine|%' AND NOT EXISTS (SELECT 1 FROM confidential_threads ct
      WHERE ct.org_id = p.org_id AND ct.root_message_id = p.thread_root_id) THEN
    SELECT bm.meta->'routineBrief'->'deliverTo' INTO dest FROM messages bm
      WHERE bm.org_id = p.org_id AND bm.id = p.trigger_message_id
        AND jsonb_typeof(bm.meta->'routineBrief'->'routineId') = 'string'
        AND jsonb_typeof(bm.meta->'routineBrief'->'routineRunId') = 'string';
    IF coalesce(dest->>'channelId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      channel_id := (dest->>'channelId')::uuid;
      thread_id := CASE WHEN coalesce(dest->>'threadId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (dest->>'threadId')::uuid END;
      SELECT (d.kind = 'dm' AND d.dm_key IS NOT NULL AND position('u:' IN d.dm_key) = 0) INTO in_agents_dm
        FROM channels d WHERE d.id = channel_id;
      in_agents_dm := coalesce(in_agents_dm, true);
      RETURN;
    END IF;
  END IF;
  channel_id := p.channel_id;
  in_agents_dm := coalesce(c.kind = 'dm' AND c.dm_key IS NOT NULL AND position('u:' IN c.dm_key) = 0, true);
  thread_id := CASE WHEN NOT in_agents_dm AND p.thread_root_id = p.trigger_message_id THEN NULL ELSE p.thread_root_id END;
END $$;--> statement-breakpoint
-- ADR 0283 §13 (fourteenth and fifteenth rounds): marks run `p_run` reached when what it read includes something
-- private from outside its own conversation. `p_places`: conversations read as places, `[{"c": channel, "t": thread
-- root, or null for the channel's top level}]`. `p_refs`: the records read (messages, runs, files, approvals,
-- outcomes, consultations, wiki pages, tasks), each placed by its own row; one that resolves to none counts (fail closed). `p_unknown`: a
-- source its reader couldn't place.
-- A run's own conversation is its channel's top level and its own thread; in an agents' DM (one per pair of agents,
-- every chain in it) only its own thread, its trigger and what was delivered to it. Another run, an approval or an
-- outcome is its conversation's when it is in the run's thread. A public channel (no audience roles) is everyone's.
-- A message relayed through a consultation is placed by that consultation's runs too; one forwarded from outside our
-- apps (`meta.readOutside`) or naming origins can't be placed. A file is everyone's when shared with everyone or in a
-- public channel, the run's conversation's when in its channel (not an agents' DM), and private otherwise, a
-- standalone Drive file included; a file or a run a reached run produced is reached.
CREATE OR REPLACE FUNCTION run_reach(p_run uuid, p_places jsonb, p_refs uuid[], p_unknown boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  r agent_runs;
  agents_dm boolean;
  own_channel uuid;
  own_thread uuid;
  delivered uuid[];
  refs uuid[] := coalesce(p_refs, '{}'::uuid[]);
  reached boolean := coalesce(p_unknown, false);
BEGIN
  SELECT * INTO r FROM agent_runs WHERE id = p_run;
  IF r.id IS NULL OR r.personal_reached THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM agents a WHERE a.org_id = r.org_id AND a.id = r.agent_id AND a.scope = 'personal') THEN
    RETURN;
  END IF;
  -- Its own conversation (eighteenth round): a routine's run works where its report goes.
  SELECT rc.channel_id, rc.thread_id, rc.in_agents_dm INTO own_channel, own_thread, agents_dm FROM run_conversation(p_run) rc;
  own_channel := coalesce(own_channel, r.channel_id);
  agents_dm := coalesce(agents_dm, true);
  IF agents_dm THEN own_thread := coalesce(own_thread, r.thread_root_id); END IF;
  delivered := array_append(coalesce(r.pending_message_ids, '{}'::uuid[]) || coalesce(r.after_message_ids, '{}'::uuid[]),
    r.trigger_message_id);
  IF NOT reached THEN
    -- Every record read resolves to a row (fail closed).
    reached := EXISTS (SELECT 1 FROM unnest(refs) x WHERE NOT (
      EXISTS (SELECT 1 FROM messages m WHERE m.org_id = r.org_id AND m.id = x)
      OR EXISTS (SELECT 1 FROM agent_runs pr WHERE pr.org_id = r.org_id AND pr.id = x)
      OR EXISTS (SELECT 1 FROM artifacts f WHERE f.org_id = r.org_id AND f.id = x)
      OR EXISTS (SELECT 1 FROM approvals ap WHERE ap.org_id = r.org_id AND ap.id = x)
      OR EXISTS (SELECT 1 FROM outcomes o WHERE o.org_id = r.org_id AND o.id = x)
      OR EXISTS (SELECT 1 FROM agent_consultations q WHERE q.org_id = r.org_id AND q.id = x)
      OR EXISTS (SELECT 1 FROM wiki_pages wp WHERE wp.org_id = r.org_id AND wp.id = x)
      OR EXISTS (SELECT 1 FROM issues i WHERE i.org_id = r.org_id AND i.id = x)));
  END IF;
  IF NOT reached THEN
    WITH msg AS (
      SELECT m.* FROM messages m WHERE m.org_id = r.org_id AND m.id = ANY(refs)
        AND m.agent_run_id IS DISTINCT FROM p_run AND NOT (m.id = ANY(delivered))
    ),
    -- The consultations it read of (a relay, a notice, the row itself). One rule (sixteenth round): placed where it was
    -- asked from (the asking run's conversation); its answer reaches only when the answering run kept an audience or
    -- reached something, and either run having reached something reaches.
    consult AS (
      SELECT q.* FROM agent_consultations q WHERE q.org_id = r.org_id AND (q.id = ANY(refs)
        OR q.id::text IN (SELECT msg.meta->'consultation'->>'id' FROM msg WHERE msg.meta ? 'consultation')
        OR q.id::text IN (SELECT msg.meta->'notice'->'refs'->>'consultationId' FROM msg
          WHERE msg.meta->'notice'->'refs' ? 'consultationId'))
    ),
    runs AS (
      SELECT pr.* FROM agent_runs pr WHERE pr.org_id = r.org_id AND pr.id <> p_run AND pr.id = ANY(refs)
    ),
    -- Each place read: (channel, thread root or null, whether it is a message at a top level of its own).
    places AS (
      SELECT (p->>'c')::uuid AS channel_id, nullif(p->>'t', '')::uuid AS thread_id, NULL::uuid AS id
        FROM jsonb_array_elements(coalesce(p_places, '[]'::jsonb)) p WHERE p ? 'c'
      -- A consultation's question read alone (`{"q": consultation}`, nineteenth round): where it was asked from.
      UNION ALL SELECT rc.channel_id, rc.thread_id, q.asker_run_id
        FROM jsonb_array_elements(coalesce(p_places, '[]'::jsonb)) p
          JOIN agent_consultations q ON q.org_id = r.org_id AND q.id::text = p->>'q'
          CROSS JOIN LATERAL run_conversation(q.asker_run_id) rc
        WHERE p ? 'q' AND q.asker_run_id <> p_run
      UNION ALL SELECT msg.channel_id, coalesce(msg.thread_id, CASE WHEN agents_dm AND msg.channel_id = own_channel THEN msg.id END), msg.id FROM msg
      -- A message it quotes (a reply to one, or a quoted passage's source): placed by its own row.
      UNION ALL SELECT qm.channel_id, coalesce(qm.thread_id, CASE WHEN agents_dm AND qm.channel_id = own_channel THEN qm.id END), qm.id
        FROM msg JOIN messages qm ON qm.org_id = r.org_id AND (qm.id::text = msg.meta->'replyTo'->>'messageId'
          OR qm.id::text IN (SELECT q->'source'->>'messageId' FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(msg.meta->'quotes') = 'array' THEN msg.meta->'quotes' ELSE '[]'::jsonb END) q))
      -- A run by its own conversation (`run_conversation`: a routine's by its report's destination).
      UNION ALL SELECT rc.channel_id, rc.thread_id, runs.id FROM runs CROSS JOIN LATERAL run_conversation(runs.id) rc
      UNION ALL SELECT rc.channel_id, rc.thread_id, q.asker_run_id
        FROM consult q CROSS JOIN LATERAL run_conversation(q.asker_run_id) rc WHERE q.asker_run_id <> p_run
      UNION ALL SELECT ap.channel_id, CASE WHEN NOT agents_dm AND ar.thread_root_id = ar.trigger_message_id
          THEN NULL ELSE ap.thread_root_id END, ap.id
        FROM approvals ap LEFT JOIN agent_runs ar ON ar.id = ap.run_id WHERE ap.org_id = r.org_id
        AND ap.id = ANY(refs) AND ap.run_id IS DISTINCT FROM p_run
      UNION ALL SELECT o.channel_id, CASE WHEN NOT agents_dm AND orr.thread_root_id = orr.trigger_message_id
          THEN NULL ELSE o.thread_root_id END, o.id
        FROM outcomes o LEFT JOIN agent_runs orr ON orr.id = o.run_id WHERE o.org_id = r.org_id
        AND o.id = ANY(refs) AND o.run_id IS DISTINCT FROM p_run
    ),
    -- The conversations its answer goes to, in an agents' DM: where the run that asked it works (one level).
    anchors AS (
      -- Its whole conversation (`run_conversation`: a routine asker's is its report's destination; in an agents' DM,
      -- the asker's own thread).
      SELECT rc.channel_id, coalesce(rc.thread_id, ar.thread_root_id) AS thread_id, rc.in_agents_dm AS dm_only
        FROM agent_consultations q JOIN agent_runs ar ON ar.id = q.asker_run_id
          CROSS JOIN LATERAL run_conversation(ar.id) rc
        WHERE agents_dm AND q.org_id = r.org_id AND q.target_run_id = p_run
    )
    SELECT
      -- A relayed message whose consultation is gone, or a message from beyond our apps: no place to read it by.
      EXISTS (SELECT 1 FROM msg WHERE (msg.meta ? 'consultation' AND NOT EXISTS (SELECT 1 FROM consult
          WHERE consult.id::text = msg.meta->'consultation'->>'id'))
        OR (msg.meta->'notice'->'refs' ? 'consultationId' AND NOT EXISTS (SELECT 1 FROM consult
          WHERE consult.id::text = msg.meta->'notice'->'refs'->>'consultationId'))
        -- A forward from a chat outside our apps (a bridge's, `origin` surface); a reply the web informed (sixteenth
        -- round: `readOutside` alone, the web tools' accepted boundary) is placed like any other message.
        OR msg.meta ? 'origins' OR (coalesce(msg.meta->>'readOutside', '') = 'true' AND msg.origin = 'surface')
        -- A quote of a message that is gone.
        OR (msg.meta->'replyTo'->>'messageId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages qm
          WHERE qm.org_id = r.org_id AND qm.id::text = msg.meta->'replyTo'->>'messageId'))
        -- A quoted passage whose source message or file is gone (sixteenth round).
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(msg.meta->'quotes') = 'array' THEN msg.meta->'quotes' ELSE '[]'::jsonb END) q
          WHERE (q->'source'->>'messageId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages qm
              WHERE qm.org_id = r.org_id AND qm.id::text = q->'source'->>'messageId'))
            OR (q->'source'->>'artifactId' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM artifacts qf
              WHERE qf.org_id = r.org_id AND qf.id::text = q->'source'->>'artifactId'))))
      -- A run that reached something: its words carry it.
      OR EXISTS (SELECT 1 FROM runs WHERE runs.personal_reached)
      -- Eighteenth round: an answer carries what its answering run reached (an unreached one's words are its own
      -- conversation's and the workspace's, as a workspace agent's, R4); a hand-off's trace carries the question, so
      -- what its asking run reached. What the asker reached after asking reaches no one through the answer.
      -- Nineteenth round: an answer shown (the row itself, a relay, a notice other than a hand-off's trace) carries its
      -- answering run's reach; every notice quotes the question, so the asker's reach when it asked (`asker_reached`);
      -- a question read alone (`{"q"}` places), the same snapshot; the question message is its asker's own words.
      OR EXISTS (SELECT 1 FROM consult q JOIN agent_runs cr ON cr.id = q.target_run_id
        WHERE cr.id <> p_run AND cr.personal_reached AND (q.id = ANY(refs)
          OR EXISTS (SELECT 1 FROM msg WHERE (msg.meta->'consultation'->>'id' = q.id::text
              AND msg.agent_run_id IS DISTINCT FROM q.asker_run_id)
            OR (msg.meta->'notice'->'refs'->>'consultationId' = q.id::text
              AND coalesce(msg.meta->'notice'->>'kind', '') <> 'hand_off'))))
      OR EXISTS (SELECT 1 FROM consult q WHERE q.asker_reached AND q.asker_run_id IS DISTINCT FROM p_run
        AND EXISTS (SELECT 1 FROM msg WHERE msg.meta->'notice'->'refs'->>'consultationId' = q.id::text))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p_places, '[]'::jsonb)) p
          JOIN agent_consultations q ON q.org_id = r.org_id AND q.id::text = p->>'q'
        WHERE p ? 'q' AND q.asker_reached AND q.asker_run_id <> p_run)
      -- A wiki page limited to people, roles, some agents or a folder's audience: not everyone's.
      OR EXISTS (SELECT 1 FROM wiki_pages wp WHERE wp.org_id = r.org_id AND wp.id = ANY(refs)
        AND (wp.restricted OR wp.audience_folder IS NOT NULL OR cardinality(wp.audience_agent_ids) > 0))
      -- A task limited to people, or tied to another conversation not everyone reads.
      OR EXISTS (SELECT 1 FROM issues i LEFT JOIN channels c ON c.id = i.channel_id
        WHERE i.org_id = r.org_id AND i.id = ANY(refs) AND (i.restricted OR (i.channel_id IS NOT NULL
          AND NOT coalesce(i.channel_id = own_channel AND NOT agents_dm, false)
          AND NOT coalesce(c.kind = 'channel' AND c.visibility = 'public' AND cardinality(c.audience_role_ids) = 0,
            false))))
      -- A place outside its own conversation that not everyone reads.
      OR EXISTS (SELECT 1 FROM places pl LEFT JOIN channels c ON c.org_id = r.org_id AND c.id = pl.channel_id
        WHERE c.id IS NULL OR (
          -- Its own channel, any thread (seventeenth round: the same readers as its own conversation, R4); in an agents'
          -- DM, one per pair of agents with every chain in it, only its own thread.
          NOT coalesce(pl.channel_id = own_channel AND (NOT agents_dm
            OR pl.thread_id IS NOT DISTINCT FROM own_thread OR pl.id IS NOT DISTINCT FROM own_thread), false)
          AND NOT EXISTS (SELECT 1 FROM anchors an WHERE an.channel_id = pl.channel_id
            AND (NOT an.dm_only OR pl.thread_id IS NULL OR pl.thread_id = an.thread_id OR pl.id = an.thread_id))
          AND NOT coalesce(c.kind = 'channel' AND c.visibility = 'public' AND cardinality(c.audience_role_ids) = 0,
            false)))
      -- A file: everyone's, its conversation's, or private (a standalone Drive file included); a reached run's.
      OR EXISTS (SELECT 1 FROM artifacts f LEFT JOIN channels c ON c.id = f.channel_id
        WHERE f.org_id = r.org_id AND (f.id = ANY(refs)
          -- A file a quoted passage came from (sixteenth round).
          OR f.id::text IN (SELECT q->'source'->>'artifactId' FROM msg, jsonb_array_elements(
            CASE WHEN jsonb_typeof(msg.meta->'quotes') = 'array' THEN msg.meta->'quotes' ELSE '[]'::jsonb END) q))
          AND (
          NOT (f.share = 'everyone' OR coalesce(f.channel_id = own_channel AND NOT agents_dm, false)
            OR coalesce(c.kind = 'channel' AND c.visibility = 'public' AND cardinality(c.audience_role_ids) = 0, false))
          -- Forty-third round: by every producer, as every other file gate counts them (`file_producers`).
          OR EXISTS (SELECT 1 FROM agent_runs vr WHERE vr.id IN (SELECT fp FROM file_producers(f.id) fp)
            AND vr.id <> p_run AND vr.personal_reached)))
    INTO reached;
  END IF;
  IF reached THEN UPDATE agent_runs SET personal_reached = true WHERE id = p_run; END IF;
END $$;--> statement-breakpoint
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
  FOR EACH ROW EXECUTE FUNCTION personal_run_taint();--> statement-breakpoint
-- Only a personal agent's run is ever held to an audience (ADR 0283 §13, twelfth round): a workspace agent's run that
-- would take one in (absorbing held words, its trigger or inbox a held message) fails instead. Runs after the taint
-- trigger (trigger order is by name), so it sees what that one absorbed.
CREATE OR REPLACE FUNCTION personal_run_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.personal_audience IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM agents a WHERE a.org_id = NEW.org_id AND a.id = NEW.agent_id AND a.scope = 'personal'
  ) THEN
    RAISE EXCEPTION 'personal_agent.workspace_run_held' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agent_runs_personal_only BEFORE INSERT OR UPDATE OF personal_audience, pending_message_ids,
  trigger_message_id ON agent_runs FOR EACH ROW EXECUTE FUNCTION personal_run_only();--> statement-breakpoint
-- What `personal_run_only` and `run_absorb` read stays as they read it (thirteenth and fourteenth rounds): an agent's
-- scope is fixed when it is created, and a run keeps its agent, so absorbing needs no lock on the agent's row and no run
-- can start on a scope that changes under it.
CREATE OR REPLACE FUNCTION personal_scope_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scope IS DISTINCT FROM OLD.scope THEN
    RAISE EXCEPTION 'personal_agent.scope_fixed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agents_scope_fixed BEFORE UPDATE OF scope ON agents
  FOR EACH ROW EXECUTE FUNCTION personal_scope_fixed();--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_agent_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'personal_agent.run_agent_fixed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER agent_runs_agent_fixed BEFORE UPDATE OF agent_id, org_id ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION run_agent_fixed();
