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
ALTER TABLE "agent_consultations" ADD COLUMN "asker_reached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "message_reactions" ADD COLUMN "audience" text[];--> statement-breakpoint
ALTER TABLE "message_held_text" ADD CONSTRAINT "message_held_text_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- ADR 0283, fifteenth round: a computer a personal agent wrote its owner's private content on, kept whatever it becomes.
CREATE TABLE "machine_personal_workspaces" (
	"org_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"owner_user_id" text NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_personal_workspaces_org_id_machine_id_owner_user_id_pk" PRIMARY KEY("org_id","machine_id","owner_user_id")
);
--> statement-breakpoint
ALTER TABLE "machine_personal_workspaces" ADD CONSTRAINT "machine_personal_workspaces_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- ADR 0283 §13, twenty-ninth round (M3): the personal agent's run a standing-context proposal came from, so its gate is
-- checked again where it is listed or decided; a personal agent's proposal without one is withheld.
ALTER TABLE "context_proposals" ADD COLUMN "source_run_id" uuid;--> statement-breakpoint
CREATE INDEX "context_proposals_source_run_id_index" ON "context_proposals" USING btree ("source_run_id");
