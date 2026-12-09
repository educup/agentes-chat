CREATE TABLE "external_agent_posts" (
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"key" text NOT NULL,
	"target" text NOT NULL,
	"message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_posts_agent_id_key_pk" PRIMARY KEY("agent_id","key")
);
--> statement-breakpoint
CREATE TABLE "external_agent_wakes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"thread_root_id" uuid,
	"reason" text NOT NULL,
	"hop" integer DEFAULT 1 NOT NULL,
	"stretch_id" uuid,
	"seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agent_wakes_agentId_messageId_unique" UNIQUE("agent_id","message_id"),
	CONSTRAINT "external_agent_wakes_agentId_seq_unique" UNIQUE("agent_id","seq"),
	CONSTRAINT "external_agent_wakes_reason" CHECK ("external_agent_wakes"."reason" in ('mention', 'dm', 'thread'))
);
--> statement-breakpoint
CREATE TABLE "external_agents" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"token_hash" text,
	"token_hint" text,
	"token_created_at" timestamp with time zone,
	"webhook_url" text,
	"webhook_key_ciphertext" text,
	"webhook_wrapped_data_key" text,
	"webhook_kek_id" text,
	"webhook_key_hint" text,
	"webhook_last_at" timestamp with time zone,
	"webhook_last_error" text,
	"last_seen_at" timestamp with time zone,
	"last_wake_at" timestamp with time zone,
	"wake_seq" bigint DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_agents_tokenHash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "mcp_event_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"principal" text NOT NULL,
	"grant_id" uuid,
	"grant_generation" integer,
	"name" text NOT NULL,
	"arguments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"url" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"secret_wrapped_data_key" text NOT NULL,
	"secret_kek_id" text NOT NULL,
	"previous_ciphertext" text,
	"previous_wrapped_data_key" text,
	"previous_kek_id" text,
	"previous_until" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_delivery_at" timestamp with time zone,
	"last_error" text,
	"failed_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- deploy-safe: recreated below for the rows with no agent, the only ones the running version writes
DROP INDEX "app_grants_oauth_unique";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "external" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app_grants" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "app_grants" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_app_requests" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "external_agent_posts" ADD CONSTRAINT "external_agent_posts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_posts" ADD CONSTRAINT "external_agent_posts_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_wakes" ADD CONSTRAINT "external_agent_wakes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_wakes" ADD CONSTRAINT "external_agent_wakes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_wakes" ADD CONSTRAINT "external_agent_wakes_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_event_subscriptions" ADD CONSTRAINT "mcp_event_subscriptions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_event_subscriptions" ADD CONSTRAINT "mcp_event_subscriptions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_event_subscriptions" ADD CONSTRAINT "mcp_event_subscriptions_grant_id_app_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."app_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_agent_posts_created_at_index" ON "external_agent_posts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "external_agent_wakes_created_at_index" ON "external_agent_wakes" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "external_agents_org_id_index" ON "external_agents" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "mcp_event_subscriptions_agent_id_index" ON "mcp_event_subscriptions" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "mcp_event_subscriptions_principal_index" ON "mcp_event_subscriptions" USING btree ("principal");--> statement-breakpoint
CREATE INDEX "mcp_event_subscriptions_expires_at_index" ON "mcp_event_subscriptions" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "app_grants" ADD CONSTRAINT "app_grants_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_app_requests" ADD CONSTRAINT "oauth_app_requests_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_grants_agent_unique" ON "app_grants" USING btree ("user_id","org_id","client_id","agent_id") WHERE "app_grants"."kind" = 'oauth' and "app_grants"."agent_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "app_grants_oauth_unique" ON "app_grants" USING btree ("user_id","org_id","client_id") WHERE "app_grants"."kind" = 'oauth' and "app_grants"."agent_id" is null;