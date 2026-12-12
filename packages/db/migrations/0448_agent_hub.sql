CREATE TABLE "agent_hub_activity" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text NOT NULL,
	"actor_id" text,
	"binding_id" uuid,
	"decision" text,
	"policy_version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_hub_bindings" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"effect" text NOT NULL,
	"input_schema" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"config" jsonb NOT NULL,
	CONSTRAINT "agent_hub_bindings_org_id_agent_id_id_pk" PRIMARY KEY("org_id","agent_id","id"),
	CONSTRAINT "agent_hub_bindings_orgId_agentId_source_name_unique" UNIQUE("org_id","agent_id","source","name")
);
--> statement-breakpoint
CREATE TABLE "agent_hub_installations" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"policy_version" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"manifest" jsonb,
	"verified_url" text,
	"delivery" text DEFAULT 'poll' NOT NULL,
	CONSTRAINT "agent_hub_installations_org_id_agent_id_pk" PRIMARY KEY("org_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agent_hub_operations" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"operation_id" text NOT NULL,
	"principal" text NOT NULL,
	"wake_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"binding_id" text NOT NULL,
	"revision" integer NOT NULL,
	"tool" text NOT NULL,
	"source" text NOT NULL,
	"requester_id" text NOT NULL,
	"digest" text NOT NULL,
	"payload" jsonb,
	"policy_hash" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"claim_id" uuid,
	"receipt_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_hub_operations_org_id_agent_id_operation_id_pk" PRIMARY KEY("org_id","agent_id","operation_id")
);
--> statement-breakpoint
CREATE TABLE "agent_hub_revisions" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_hub_revisions_org_id_agent_id_revision_pk" PRIMARY KEY("org_id","agent_id","revision")
);
--> statement-breakpoint
CREATE TABLE "agent_hub_rules" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"role_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"context" text NOT NULL,
	"channel_id" uuid,
	CONSTRAINT "agent_hub_rules_org_id_agent_id_binding_id_role_id_pk" PRIMARY KEY("org_id","agent_id","binding_id","role_id")
);
--> statement-breakpoint
ALTER TABLE "external_approvals" ADD COLUMN "managed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_hub_activity" ADD CONSTRAINT "agent_hub_activity_org_id_agent_id_agent_hub_installations_org_id_agent_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agent_hub_installations"("org_id","agent_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_bindings" ADD CONSTRAINT "agent_hub_bindings_org_id_agent_id_agent_hub_installations_org_id_agent_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agent_hub_installations"("org_id","agent_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_installations" ADD CONSTRAINT "agent_hub_installations_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_operations" ADD CONSTRAINT "agent_hub_operations_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_revisions" ADD CONSTRAINT "agent_hub_revisions_org_id_agent_id_agent_hub_installations_org_id_agent_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agent_hub_installations"("org_id","agent_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_rules" ADD CONSTRAINT "agent_hub_rules_org_id_agent_id_binding_id_agent_hub_bindings_org_id_agent_id_id_fk" FOREIGN KEY ("org_id","agent_id","binding_id") REFERENCES "public"."agent_hub_bindings"("org_id","agent_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_rules" ADD CONSTRAINT "agent_hub_rules_org_id_role_id_org_roles_org_id_id_fk" FOREIGN KEY ("org_id","role_id") REFERENCES "public"."org_roles"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hub_rules" ADD CONSTRAINT "agent_hub_rules_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_hub_activity_org_id_agent_id_at_index" ON "agent_hub_activity" USING btree ("org_id","agent_id","at");--> statement-breakpoint
CREATE INDEX "agent_hub_operations_org_id_agent_id_state_expires_at_index" ON "agent_hub_operations" USING btree ("org_id","agent_id","state","expires_at");