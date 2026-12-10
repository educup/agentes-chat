ALTER TABLE "connector_connections" ADD COLUMN "moved_to_team_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "telegram_updates" ADD COLUMN "audience" text;--> statement-breakpoint
ALTER TABLE "telegram_updates" ADD COLUMN "audience_user_id" text;--> statement-breakpoint
ALTER TABLE "mail_watches" ADD COLUMN "trigger_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "telegram_updates" ADD CONSTRAINT "telegram_updates_audience_user_id_users_id_fk" FOREIGN KEY ("audience_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A Telegram bot moved to the team before this column (the only connection that reads it): its latest move, as its
-- audit records it. Per connection, on the log's (org_id, created_at) index from the connection's creation on.
UPDATE "connector_connections" c SET "moved_to_team_at" = (
  SELECT max(a."created_at") FROM "audit_log" a
  WHERE a."org_id" = c."org_id" AND a."created_at" >= c."created_at"
    AND a."action" = 'connector.moved' AND a."target_type" = 'connector_connection' AND a."target_id" = c."id"::text
)
WHERE c."connector" = 'telegram' AND c."owner_user_id" IS NULL AND c."moved_to_team_at" IS NULL;--> statement-breakpoint
-- What a bot kept before its audience was recorded: a personal bot's is its person's.
UPDATE "telegram_updates" t SET "audience" = 'person', "audience_user_id" = c."owner_user_id"
FROM "connector_connections" c
WHERE c."id" = t."connection_id" AND c."owner_user_id" IS NOT NULL AND t."audience" IS NULL;--> statement-breakpoint
-- A team bot's is the team's, unless it was a person's before (moved to the team): that stays unset, and withheld.
UPDATE "telegram_updates" t SET "audience" = 'team'
FROM "connector_connections" c
WHERE c."id" = t."connection_id" AND c."owner_user_id" IS NULL AND c."moved_to_team_at" IS NULL AND t."audience" IS NULL;
