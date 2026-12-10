ALTER TABLE "telegram_updates" ADD COLUMN "audience" text;--> statement-breakpoint
ALTER TABLE "telegram_updates" ADD COLUMN "audience_user_id" text;--> statement-breakpoint
ALTER TABLE "telegram_updates" ADD CONSTRAINT "telegram_updates_audience_user_id_users_id_fk" FOREIGN KEY ("audience_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- What a bot kept before its audience was recorded: a personal bot's is its person's.
UPDATE "telegram_updates" t SET "audience" = 'person', "audience_user_id" = c."owner_user_id"
FROM "connector_connections" c
WHERE c."id" = t."connection_id" AND c."owner_user_id" IS NOT NULL AND t."audience" IS NULL;--> statement-breakpoint
-- A team bot's is the team's, unless it was a person's before (moved to the team): that stays unset, and withheld.
UPDATE "telegram_updates" t SET "audience" = 'team'
FROM "connector_connections" c
WHERE c."id" = t."connection_id" AND c."owner_user_id" IS NULL AND t."audience" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "audit_log" a
    WHERE a."org_id" = c."org_id" AND a."action" = 'connector.moved'
      AND a."target_type" = 'connector_connection' AND a."target_id" = c."id"::text
  );
