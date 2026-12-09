CREATE TABLE "routine_chat_receipts" (
	"org_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "routine_chat_receipts_routine_id_key_pk" PRIMARY KEY("routine_id","key")
);
--> statement-breakpoint
ALTER TABLE "message_reactions" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD COLUMN "via_router" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_apps" ADD COLUMN "routine_delivery_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "chat_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_chat_receipts" ADD CONSTRAINT "routine_chat_receipts_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_chat_receipts_expires_at_index" ON "routine_chat_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "routine_runs_chat_starts_idx" ON "routine_runs" USING btree ("routine_id","chat_started_at") WHERE "routine_runs"."chat_started_at" is not null;
--> statement-breakpoint
-- Backfill starts from the time the agent run was created (reminders have no agent run).
UPDATE "routine_runs" r
SET "chat_started_at" = coalesce(
  (SELECT a."created_at" FROM "agent_runs" a WHERE a."id" = r."agent_run_id"),
  CASE WHEN r."code" = 'reminder_sent' THEN r."finished_at" END
)
WHERE r."event"->>'type' IN ('chat.message', 'chat.reaction')
  AND (r."agent_run_id" IS NOT NULL OR r."code" = 'reminder_sent');
--> statement-breakpoint
INSERT INTO "routine_chat_receipts" ("org_id", "routine_id", "key", "expires_at")
SELECT r."org_id", r."routine_id", seen."key", max(r."created_at") + interval '7 days'
FROM "routine_runs" r
CROSS JOIN LATERAL jsonb_array_elements_text(
  coalesce(r."event"->'dedupeKeys', '[]'::jsonb) || jsonb_build_array(r."dedupe_key")
) seen("key")
WHERE r."event"->>'type' = 'chat.message' AND seen."key" LIKE 'chat.message:%'
  AND r."created_at" > now() - interval '7 days'
GROUP BY r."org_id", r."routine_id", seen."key"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- A legacy reaction cannot be tied to an insertion, so its snapshots are dropped.
UPDATE "routine_runs" r
SET "event" = jsonb_strip_nulls(jsonb_build_object(
  'type', r."event"->'type',
  'gathered', r."event"->'gathered',
  'held', r."event"->'held',
  'line', r."event"->'line',
  'waitingFor', r."event"->'waitingFor',
  'extra', r."event"->'extra',
  'events', coalesce((
    SELECT jsonb_agg(jsonb_build_object('messageId', kept.val->'messageId') ORDER BY kept.ord)
    FROM (
      SELECT val, ord
      FROM jsonb_array_elements(coalesce(r."event"->'events', jsonb_build_array(r."event")))
        WITH ORDINALITY e(val, ord)
      WHERE r."event"->>'type' = 'chat.message' AND val ? 'messageId'
      ORDER BY ord DESC LIMIT 10
    ) kept
  ), '[]'::jsonb)
))
WHERE r."event"->>'type' IN ('chat.message', 'chat.reaction');
--> statement-breakpoint
UPDATE "agent_runs" a
SET "transcript" = jsonb_set(a."transcript", '{system}', (
  SELECT jsonb_agg(
    CASE WHEN b.val->>'text' LIKE '%<external_data source="chat">%'
      THEN jsonb_set(b.val, '{text}', to_jsonb(split_part(b.val->>'text', E'\n\nWhat fired this run:', 1)))
      ELSE b.val END ORDER BY b.ord
  ) FROM jsonb_array_elements(a."transcript"->'system') WITH ORDINALITY b(val, ord)
))
WHERE jsonb_typeof(a."transcript"->'system') = 'array'
  AND EXISTS (
    SELECT 1 FROM "routine_runs" r WHERE r."agent_run_id" = a."id"
      AND r."event"->>'type' IN ('chat.message', 'chat.reaction')
  )
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(a."transcript"->'system') AS b(val)
    WHERE b.val->>'text' LIKE '%<external_data source="chat">%'
  );
--> statement-breakpoint
DELETE FROM "routine_chat_watches" w USING "channels" c
WHERE w."org_id" = c."org_id" AND w."channel_id" = c."id" AND c."deleted_at" IS NOT NULL;
