SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "search_documents" ADD COLUMN "legacy_indexer" boolean;--> statement-breakpoint
ALTER TABLE "search_documents" ALTER COLUMN "legacy_indexer" SET DEFAULT true;
