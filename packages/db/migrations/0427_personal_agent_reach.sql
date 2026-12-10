CREATE TABLE "message_held_text" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "reach" jsonb DEFAULT '{"channels":{"mode":"mentioned"},"dms":{"mode":"mentioned"}}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "audience" text[];--> statement-breakpoint
ALTER TABLE "live_docs" ADD COLUMN "folded_run_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "personal_audience" text[];--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "personal_reached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "message_held_text" ADD CONSTRAINT "message_held_text_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;