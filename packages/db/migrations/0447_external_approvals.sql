CREATE TABLE "external_approvals" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"operation_id" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"source_message_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"requester_id" text NOT NULL,
	"role_ids" uuid[] NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "external_approvals_agent_id_operation_id_pk" PRIMARY KEY("agent_id","operation_id"),
	CONSTRAINT "external_approvals_orgId_messageId_unique" UNIQUE("org_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "external_approvals" ADD CONSTRAINT "external_approvals_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_approvals" ADD CONSTRAINT "external_approvals_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_approvals_agent_id_status_decided_at_index" ON "external_approvals" USING btree ("agent_id","status","decided_at");