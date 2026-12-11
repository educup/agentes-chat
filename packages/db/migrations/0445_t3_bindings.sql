CREATE TABLE "t3_bindings" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"owner" text NOT NULL,
	"origin" text NOT NULL,
	"generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"pending" text,
	"pending_until" timestamp with time zone,
	"credential" jsonb,
	"expires" timestamp with time zone,
	"environment_id" text,
	"thread_id" text,
	"allowed_users" text[] DEFAULT '{}' NOT NULL,
	"allowed_channels" uuid[] DEFAULT '{}' NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"active_wake" uuid,
	"remote_run" text,
	"state" text DEFAULT 'authorizing' NOT NULL,
	CONSTRAINT "t3_bindings_threadId_unique" UNIQUE("thread_id")
);
--> statement-breakpoint
ALTER TABLE "t3_bindings" ADD CONSTRAINT "t3_bindings_agent_id_external_agents_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."external_agents"("agent_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "t3_bindings" ADD CONSTRAINT "t3_bindings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "t3_bindings" ADD CONSTRAINT "t3_bindings_owner_users_id_fk" FOREIGN KEY ("owner") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;