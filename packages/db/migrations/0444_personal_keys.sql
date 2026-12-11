ALTER TABLE "provider_credentials" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "person_usage_months" ADD COLUMN "personal_nano_usd" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_credentials_org_id_owner_user_id_index" ON "provider_credentials" USING btree ("org_id","owner_user_id");--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_owned_provider" CHECK ("provider_credentials"."owner_user_id" is null or "provider_credentials"."provider" <> 'custom');--> statement-breakpoint
ALTER TABLE "person_usage_months" ADD CONSTRAINT "person_usage_months_personal" CHECK ("person_usage_months"."personal_nano_usd" >= 0);