ALTER TABLE "agents" ADD COLUMN "scope" text DEFAULT 'workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "admin_hold_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "admin_hold_by" text;--> statement-breakpoint
ALTER TABLE "organization_settings" ADD COLUMN "personal_agents" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_scope" CHECK ("agents"."scope" in ('workspace', 'personal')) NOT VALID;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_personal_shape" CHECK ("agents"."scope" <> 'personal' or ("agents"."owner_role_id" is null and "agents"."builtin" is null
        and "agents"."audience_mode" = 'owner' and cardinality("agents"."audience_user_ids") = 0
        and cardinality("agents"."audience_role_ids") = 0 and not "agents"."consultable" and not "agents"."plan_for_others"
        and cardinality("agents"."editor_user_ids") = 0 and cardinality("agents"."editor_role_ids") = 0
        and ("agents"."owner_user_id" is not null or "agents"."archived_at" is not null))) NOT VALID;