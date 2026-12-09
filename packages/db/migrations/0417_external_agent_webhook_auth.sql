ALTER TABLE "external_agents" ADD COLUMN "webhook_auth" text DEFAULT 'bearer' NOT NULL;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_header_name" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_body" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_previous_ciphertext" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_previous_wrapped_data_key" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_previous_kek_id" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "webhook_previous_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_agents" ADD COLUMN "template" text;--> statement-breakpoint
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_webhook_auth" CHECK ("external_agents"."webhook_auth" in ('bearer', 'hmac', 'header'));