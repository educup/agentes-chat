-- Widgets take fixed sizes in the board's cells (ADR 0135 §23): 2, 4 or 8 wide on an 8-column board and 2 to 4 rows
-- tall, instead of 1 or 2 columns of a 4-column board and 1 or 2 rows. One column becomes 2 cells and two 4; two rows
-- become 4, and one row 3 for a tall kind (list, rank, status, funnel, text, days: `TALL_KINDS`), else 2. A home
-- board's fixed tiles go the same way, one row becoming 3.
ALTER TABLE "dashboard_widgets" ALTER COLUMN "w" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "dashboard_widgets" ALTER COLUMN "h" SET DEFAULT 2;--> statement-breakpoint
UPDATE "dashboard_widgets"
SET
  "w" = CASE WHEN "w" >= 2 THEN 4 ELSE 2 END,
  "h" = CASE
    WHEN "h" >= 2 THEN 4
    WHEN coalesce("kind", "format") IN ('list', 'rank', 'status', 'funnel', 'text', 'days') THEN 3
    ELSE 2
  END;--> statement-breakpoint
UPDATE "dashboards"
SET "home_tiles" = (
  SELECT coalesce(
    jsonb_agg(
      x.tile || jsonb_build_object(
        'w', CASE WHEN (x.tile->>'w')::numeric >= 2 THEN 4 ELSE 2 END,
        'h', CASE WHEN (x.tile->>'h')::numeric >= 2 THEN 4 ELSE 3 END
      )
      ORDER BY x.n
    ),
    '[]'::jsonb
  )
  FROM jsonb_array_elements("dashboards"."home_tiles") WITH ORDINALITY AS x(tile, n)
)
WHERE jsonb_typeof("home_tiles") = 'array' AND jsonb_array_length("home_tiles") > 0;
