-- ADR 0283 §11: a personal external agent's credentials, parked by the deploy while a server without phase 4 serves
-- this database, and restored after.
CREATE TABLE "personal_agent_parked_credentials" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"external" jsonb NOT NULL,
	"grants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"parked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- ADR 0283 §11: a code redeems only on the generation of the connection it was decided for.
ALTER TABLE "oauth_app_requests" ADD COLUMN "grant_generation" integer;--> statement-breakpoint
-- ADR 0283 §13: a run's provenance's second property, `origins` (below): every conversation its words may come from.
ALTER TABLE "agent_runs" ADD COLUMN "absorbed_origins" jsonb;--> statement-breakpoint
-- Parked credentials go with their workspace (a table made just above: empty, nothing to scan).
ALTER TABLE "personal_agent_parked_credentials" ADD CONSTRAINT "personal_agent_parked_credentials_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- ADR 0283 §13: a wake for another agent's question (`consultation`) or hand-off (`note`).
-- NOT VALID: every row before this holds the old rule, which the new one only widens, so the table isn't scanned under
-- an exclusive lock. New rows are checked.
-- deploy-safe: the same constraint is added back at once, wider; the running version writes only rows it allows
ALTER TABLE "external_agent_wakes" DROP CONSTRAINT "external_agent_wakes_reason";--> statement-breakpoint
ALTER TABLE "external_agent_wakes" ADD CONSTRAINT "external_agent_wakes_reason" CHECK ("external_agent_wakes"."reason" in ('mention', 'dm', 'thread', 'consultation', 'note')) NOT VALID;--> statement-breakpoint
-- ADR 0283 §13: `origins`, a run's provenance's second property (0428's functions, extended: no path changes). The
-- conversations, and the message each chain started from, that a run's words may come from: `{channelId, messageId}`,
-- or `{unknown: true}` for a hand-over that recorded none (no external agent reads it). Kept: ∪.
CREATE OR REPLACE FUNCTION run_origins_union(a jsonb, b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  select case when a is null and b is null then null else coalesce((select jsonb_agg(x order by x::text) from (
    select distinct case when e ? 'unknown' then '{"unknown": true}'::jsonb
      else jsonb_build_object('channelId', e ->> 'channelId', 'messageId', coalesce(e -> 'messageId', 'null'::jsonb)) end x
    from jsonb_array_elements(
      (case when jsonb_typeof(a) = 'array' then a else '[]'::jsonb end)
      || (case when jsonb_typeof(b) = 'array' then b else '[]'::jsonb end)) e
    where jsonb_typeof(e) = 'object') d), '[]'::jsonb) end
$$;--> statement-breakpoint
-- What the words a run produced may carry: what it absorbed, and where it worked (none for an agents' DM, whose words
-- all came from other runs; a routine's room counts, so what such a run says reaches no external agent that can't
-- read it).
CREATE OR REPLACE FUNCTION run_origins_of_run(r agent_runs) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select run_origins_union(r.absorbed_origins, case when exists (select 1 from channels c where c.id = r.channel_id
      and c.kind = 'dm' and c.dm_key is not null and position('u:' in c.dm_key) = 0
      and c.dm_key not like 'routine|%') then '[]'::jsonb
    else jsonb_build_array(jsonb_build_object('channelId', r.channel_id, 'messageId', to_jsonb(r.trigger_message_id)))
    end)
$$;--> statement-breakpoint
-- The audience as 0428 keeps it (only a personal agent's run is held, phase 2's twelfth round); the sources for every
-- run, a workspace agent's included: they decide which external agent it may consult, whoever it works for.
CREATE OR REPLACE FUNCTION run_absorb(r agent_runs, p jsonb) RETURNS agent_runs LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p ? 'audience' AND jsonb_typeof(p->'audience') = 'array'
    AND EXISTS (SELECT 1 FROM agents a WHERE a.org_id = r.org_id AND a.id = r.agent_id AND a.scope = 'personal') THEN
    r.personal_audience := personal_audience_both(r.personal_audience,
      array(SELECT jsonb_array_elements_text(p->'audience')));
  END IF;
  IF p ? 'origins' AND jsonb_typeof(p->'origins') = 'array' AND jsonb_array_length(p->'origins') > 0 THEN
    r.absorbed_origins := run_origins_union(r.absorbed_origins, p->'origins');
  END IF;
  RETURN r;
END $$;--> statement-breakpoint
-- What a message carries into the run that reads it: its audience, and the sources of another agent's question or note
-- (`meta.consultation.origins`; none recorded: unknown) or of an answer delivered as a notice (`meta.origins`).
CREATE OR REPLACE FUNCTION run_provenance_of(m messages) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select (case when m.audience is null then '{}'::jsonb else jsonb_build_object('audience', to_jsonb(m.audience)) end)
    || (case when m.meta ? 'consultation' or m.meta ? 'origins' then jsonb_build_object('origins', run_origins_union(
        case when not (m.meta ? 'consultation') then null
          when jsonb_typeof(m.meta -> 'consultation' -> 'origins') = 'array'
            and jsonb_array_length(m.meta -> 'consultation' -> 'origins') > 0 then m.meta -> 'consultation' -> 'origins'
          else '[{"unknown": true}]'::jsonb end,
        case when jsonb_typeof(m.meta -> 'origins') = 'array' then m.meta -> 'origins' end))
      else '{}'::jsonb end)
$$;--> statement-breakpoint
-- What a run carries into the one that goes on from it, or reads what it produced.
CREATE OR REPLACE FUNCTION run_provenance_of_run(r agent_runs) RETURNS jsonb LANGUAGE sql STABLE AS $$
  select (case when r.personal_audience is null then '{}'::jsonb
      else jsonb_build_object('audience', to_jsonb(r.personal_audience)) end)
    || jsonb_build_object('origins', run_origins_of_run(r))
$$;--> statement-breakpoint
-- Two provenances as one reader absorbing both keeps them (audience ∩, origins ∪).
CREATE OR REPLACE FUNCTION run_provenance_combine(a jsonb, b jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  select (case when a ? 'audience' and b ? 'audience'
      then a || b || jsonb_build_object('audience', to_jsonb(personal_audience_both(
        array(select jsonb_array_elements_text(a->'audience')), array(select jsonb_array_elements_text(b->'audience')))))
      else a || b end)
    || (case when a ? 'origins' or b ? 'origins'
      then jsonb_build_object('origins', run_origins_union(a->'origins', b->'origins')) else '{}'::jsonb end)
$$;--> statement-breakpoint
-- Absorbs `p` into the run `p_run`: one statement, written only when it changes something. Both properties are
-- computed from the row the UPDATE locks (`r`, re-read after a concurrent writer commits), never from a second read:
-- two absorptions at once each keep the other's narrowing and sources.
CREATE OR REPLACE FUNCTION run_absorb_into(p_run uuid, p jsonb) RETURNS void LANGUAGE sql AS $$
  update agent_runs r set personal_audience = (run_absorb(r, p)).personal_audience,
    absorbed_origins = (run_absorb(r, p)).absorbed_origins
  where r.id = p_run and ((run_absorb(r, p)).personal_audience is distinct from r.personal_audience
    or (run_absorb(r, p)).absorbed_origins is distinct from r.absorbed_origins)
$$;
--> statement-breakpoint
-- ADR 0283 §13: a held message's sources stay on its row, as ids (phase 2's allowlist, `held_meta_rule`, extended:
-- the paths of a question's or note's sources and of an answer's, each a uuid or `unknown`), so the run that takes it
-- still absorbs them (`run_provenance_of`) and an external agent's read still checks them. Phase 2's rule is kept
-- whole under another name and asked for every other path.
-- deploy-safe: renamed and replaced in the same migration; only the database's own redaction calls it, by name
ALTER FUNCTION held_meta_rule(text) RENAME TO held_meta_rule_core;--> statement-breakpoint
CREATE OR REPLACE FUNCTION held_meta_rule(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  select coalesce('{"consultation.origins[].channelId":"uuid","consultation.origins[].messageId":"uuid","consultation.origins[].unknown":"bool","origins[].channelId":"uuid","origins[].messageId":"uuid","origins[].unknown":"bool"}'::jsonb ->> p,
    held_meta_rule_core(p))
$$;
