ALTER TABLE "outbox" ADD COLUMN "operator_private" boolean;
--> statement-breakpoint
-- Queue payloads are pruned, and a source can disappear. Persist privacy when it is queued.
CREATE FUNCTION outbox_source_private(queue_org uuid, queue_kind text, queue_payload jsonb, queue_key text)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  source_text text;
  source_id uuid;
  source_kind text;
  private boolean;
BEGIN
  IF queue_kind NOT IN ('agent_run.execute', 'search.index') THEN RETURN false; END IF;

  IF queue_kind = 'agent_run.execute' THEN
    source_text := coalesce(nullif(split_part(queue_key, ':', 2), ''), queue_payload->>'runId');
    IF queue_payload ? 'runId' AND queue_payload->>'runId' IS DISTINCT FROM source_text THEN RETURN true; END IF;
  ELSE
    source_text := coalesce(queue_payload->>'sourceId', split_part(queue_key, ':', 3));
  END IF;
  IF source_text IS NULL OR source_text !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN true; END IF;
  source_id := source_text::uuid;

  IF queue_kind = 'agent_run.execute' THEN
    SELECT a.scope = 'personal' OR EXISTS (
      SELECT 1 FROM channels c JOIN agents pa ON pa.org_id = c.org_id AND pa.scope = 'personal'
        AND concat('a:', pa.id) = ANY(string_to_array(c.dm_key, '|'))
      WHERE c.org_id = r.org_id AND c.id = r.channel_id AND c.kind = 'dm'
    ) INTO private
    FROM agent_runs r JOIN agents a ON a.org_id = r.org_id AND a.id = r.agent_id
    WHERE r.org_id = queue_org AND r.id = source_id;
    RETURN coalesce(private, true);
  END IF;

  source_kind := coalesce(queue_payload->>'kind', split_part(queue_key, ':', 2));
  WITH source AS (
    SELECT ARRAY[m.channel_id] AS channels, ARRAY[m.author_agent_id::text, r.agent_id::text] AS actors
      FROM messages m LEFT JOIN agent_runs r ON r.org_id = m.org_id AND r.id = m.agent_run_id
      WHERE source_kind = 'message' AND m.org_id = queue_org AND m.id = source_id
    UNION ALL
    SELECT i.channel_ids, ARRAY[i.agent_id::text]
      FROM context_items i WHERE source_kind = 'context_item' AND i.org_id = queue_org AND i.id = source_id
    UNION ALL
    SELECT ARRAY[f.channel_id], ARRAY[f.created_by_id, f.updated_by_id]
      FROM artifacts f WHERE source_kind = 'file' AND f.org_id = queue_org AND f.id = source_id
    UNION ALL
    SELECT ARRAY[i.channel_id], ARRAY[i.created_by_id]
      FROM issues i WHERE source_kind = 'issue' AND i.org_id = queue_org AND i.id = source_id
    UNION ALL
    SELECT ARRAY[]::uuid[], ARRAY[p.created_by_id, p.updated_by_id]
      FROM wiki_pages p WHERE source_kind = 'wiki' AND p.org_id = queue_org AND p.id = source_id
    UNION ALL
    SELECT ARRAY[t.channel_id], ARRAY[t.agent_id::text]
      FROM team_actions t WHERE source_kind = 'action' AND t.org_id = queue_org AND t.id = source_id
  )
  SELECT EXISTS (
    SELECT 1 FROM agents pa WHERE pa.org_id = queue_org AND pa.scope = 'personal'
      AND (pa.id::text = ANY(s.actors) OR EXISTS (
        SELECT 1 FROM channels c WHERE c.org_id = queue_org AND c.id = ANY(s.channels) AND c.kind = 'dm'
          AND concat('a:', pa.id) = ANY(string_to_array(c.dm_key, '|'))
      ))
  ) INTO private FROM source s;
  RETURN coalesce(private, true);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION outbox_record_operator_privacy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- An AFTER trigger sees the message and runs inserted in the same data-modifying CTE as their jobs.
  UPDATE outbox SET operator_private = outbox_source_private(NEW.org_id, NEW.kind, NEW.payload, NEW.dedupe_key)
  WHERE id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbox_operator_privacy AFTER INSERT ON outbox FOR EACH ROW
  WHEN (NEW.kind IN ('agent_run.execute', 'search.index')) EXECUTE FUNCTION outbox_record_operator_privacy();
