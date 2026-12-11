ALTER TYPE "public"."usage_kind" ADD VALUE 'video';--> statement-breakpoint
CREATE TABLE "video_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"run_id" uuid,
	"person_id" text,
	"channel_id" uuid NOT NULL,
	"thread_id" uuid,
	"hop" integer DEFAULT 0 NOT NULL,
	"stretch_id" uuid,
	"model" text NOT NULL,
	"prompt" text NOT NULL,
	"seconds" integer NOT NULL,
	"aspect" text NOT NULL,
	"resolution" text NOT NULL,
	"audio" boolean NOT NULL,
	"first_frame_id" uuid,
	"last_frame_id" uuid,
	"caption" text DEFAULT '' NOT NULL,
	"follow_up" text,
	"provider" text NOT NULL,
	"credential_id" uuid,
	"job_id" text,
	"reservation_id" uuid,
	"status" text DEFAULT 'working' NOT NULL,
	"error" text,
	"said" text,
	"file_id" uuid,
	"usage_record_id" uuid,
	"message_id" uuid,
	"checks" integer DEFAULT 0 NOT NULL,
	"cost_nano_usd" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "video_requests" ADD CONSTRAINT "video_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_requests" ADD CONSTRAINT "video_requests_org_id_agent_id_agents_org_id_id_fk" FOREIGN KEY ("org_id","agent_id") REFERENCES "public"."agents"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "video_requests_org_id_agent_id_created_at_index" ON "video_requests" USING btree ("org_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "video_requests_org_id_status_index" ON "video_requests" USING btree ("org_id","status");