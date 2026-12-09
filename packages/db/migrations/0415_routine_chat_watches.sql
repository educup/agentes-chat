CREATE TABLE "routine_chat_watches" (
	"org_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_chat_watches_routine_id_channel_id_pk" PRIMARY KEY("routine_id","channel_id")
);
--> statement-breakpoint
ALTER TABLE "routine_chat_watches" ADD CONSTRAINT "routine_chat_watches_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_chat_watches" ADD CONSTRAINT "routine_chat_watches_org_id_channel_id_channels_org_id_id_fk" FOREIGN KEY ("org_id","channel_id") REFERENCES "public"."channels"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_chat_watches_org_id_channel_id_kind_index" ON "routine_chat_watches" USING btree ("org_id","channel_id","kind");