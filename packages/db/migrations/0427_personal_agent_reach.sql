ALTER TABLE "agents" ADD COLUMN "reach" jsonb DEFAULT '{"channels":{"mode":"mentioned"},"dms":{"mode":"mentioned"}}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "audience" text[];--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "personal_audience" text[];