ALTER TABLE "machine_accounts" ADD COLUMN "turn_activity" jsonb;
--> statement-breakpoint
ALTER TABLE "outbox" ADD COLUMN "usage_deadline" jsonb;
