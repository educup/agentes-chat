-- ADR 0237: since when a lending computer online fails its lent connections; borrowers pass it over meanwhile.
ALTER TABLE "machines" ADD COLUMN "egress_stalled_at" timestamp with time zone;
