ALTER TABLE "machine_accounts" ADD COLUMN "turn_activity" jsonb;
--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "usage_deadline" jsonb;
--> statement-breakpoint
UPDATE "outbox" SET "usage_deadline" = '{"protected": true}'::jsonb
WHERE "payload" ? 'usageDeadline' AND "usage_deadline" IS NULL;
