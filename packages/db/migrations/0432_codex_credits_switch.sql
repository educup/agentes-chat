ALTER TABLE "machine_accounts" ADD COLUMN "credits_on" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "own_credits_on" boolean DEFAULT false NOT NULL;