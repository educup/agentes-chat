CREATE TABLE "forum_settings" (
	"org_id" uuid NOT NULL,
	"channel_id" uuid PRIMARY KEY NOT NULL,
	"settings" jsonb NOT NULL,
	"configured_by" text
);
--> statement-breakpoint
CREATE TABLE "forum_imports" (
	"org_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"message_id" uuid,
	CONSTRAINT "forum_imports_app_id_channel_id_digest_pk" PRIMARY KEY("app_id","channel_id","digest")
);
--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "layout" text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
ALTER TABLE "forum_settings" ADD CONSTRAINT "forum_settings_configured_by_users_id_fk" FOREIGN KEY ("configured_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_settings" ADD CONSTRAINT "forum_settings_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_imports" ADD CONSTRAINT "forum_imports_app_id_integration_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."integration_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forum_imports" ADD CONSTRAINT "forum_imports_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;