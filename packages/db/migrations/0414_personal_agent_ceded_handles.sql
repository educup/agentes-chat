ALTER TABLE "agents" ADD COLUMN "ceded_handles" text[] DEFAULT '{}'::text[] NOT NULL;
--> statement-breakpoint
WITH personal AS MATERIALIZED (
  SELECT id, org_id, created_at FROM agents WHERE scope = 'personal'
), ceded AS (
  SELECT a.id, array_agg(DISTINCT log.details->>'from') AS handles
  FROM personal a
  JOIN audit_log log ON log.org_id = a.org_id AND log.target_id = a.id::text
    AND log.created_at >= a.created_at
  WHERE log.action = 'agent.handle_ceded' AND log.target_type = 'agent'
    AND log.details->>'from' ~ '^[a-z0-9_-]{1,32}$'
  GROUP BY a.id
)
UPDATE agents AS a
SET ceded_handles = ceded.handles,
    previous_handles = ARRAY(SELECT h FROM unnest(a.previous_handles) AS h WHERE h <> ALL(ceded.handles))
FROM ceded
WHERE a.id = ceded.id;
