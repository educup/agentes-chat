-- ADR 0283 §11: a personal external agent's credentials, parked by the deploy while a server without phase 4 serves
-- this database, and restored after.
CREATE TABLE "personal_agent_parked_credentials" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"external" jsonb NOT NULL,
	"grants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"parked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- ADR 0283 §11: a code redeems only on the generation of the connection it was decided for.
ALTER TABLE "oauth_app_requests" ADD COLUMN "grant_generation" integer;--> statement-breakpoint
-- ADR 0283 §13: every source of the questions and notes a run took, a coalesced one included (`absorbOrigins`).
ALTER TABLE "agent_runs" ADD COLUMN "absorbed_origins" jsonb;--> statement-breakpoint
-- Parked credentials go with their workspace (a table made just above: empty, nothing to scan).
ALTER TABLE "personal_agent_parked_credentials" ADD CONSTRAINT "personal_agent_parked_credentials_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- ADR 0283 §13: a wake for another agent's question (`consultation`) or hand-off (`note`).
-- NOT VALID: every row before this holds the old rule, which the new one only widens, so the table isn't scanned under
-- an exclusive lock. New rows are checked.
-- deploy-safe: the same constraint is added back at once, wider; the running version writes only rows it allows
ALTER TABLE "external_agent_wakes" DROP CONSTRAINT "external_agent_wakes_reason";--> statement-breakpoint
ALTER TABLE "external_agent_wakes" ADD CONSTRAINT "external_agent_wakes_reason" CHECK ("external_agent_wakes"."reason" in ('mention', 'dm', 'thread', 'consultation', 'note')) NOT VALID;
