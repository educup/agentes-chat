-- A server's tools come in working at a level instead of hidden until a person saves them (ADR 0016 addendum of
-- 2026-12-09). Rows stored with no level take the one a new tool would: the classifier's, but approval when the tool
-- is sensitive or the level was a guess (the judge's, a failed judge or no suggestion at all). `confirmed_at` stays
-- empty, so a guessed tool is still marked new until a person picks its level.
UPDATE "custom_tools"
SET "access" = CASE
  WHEN "sensitive"
    OR "suggestion_source" IS NULL
    OR "suggestion_source" IN ('judge', 'judge_failed')
    OR "suggested_access" IS NULL
    OR "suggested_access" NOT IN ('read', 'write', 'approval')
  THEN 'approval'
  ELSE "suggested_access"
END
WHERE "access" IS NULL;
