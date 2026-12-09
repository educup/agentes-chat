-- Codex used to run these saved levels as high. Keep that behavior until a person chooses a new level.
UPDATE "agents" SET "brain_effort" = 'high' WHERE "brain" = 'codex' AND "brain_effort" IN ('xhigh', 'max');
--> statement-breakpoint
UPDATE "right_hand_brains" SET "brain_effort" = 'high' WHERE "brain" = 'codex' AND "brain_effort" IN ('xhigh', 'max');
--> statement-breakpoint
UPDATE "organization_settings"
SET "agent_setup" = jsonb_set("agent_setup", '{effort}', '"high"'::jsonb)
WHERE "agent_setup"->>'brain' = 'codex' AND "agent_setup"->>'effort' IN ('xhigh', 'max');
