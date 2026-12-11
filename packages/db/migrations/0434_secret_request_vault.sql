ALTER TABLE "secret_requests" ADD COLUMN "typed_username" text;--> statement-breakpoint
ALTER TABLE "secret_requests" ADD COLUMN "vault_item_id" uuid;