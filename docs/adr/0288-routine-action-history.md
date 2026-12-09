# 0288. A routine reads earlier actions as history

- Status: Accepted
- Date: 2026-12-09
- Amends: [0053 §4 and §7](0053-routines-unattended-work.md)

The routine's own room is reused across firings. The conversation's “Recent actions” framing told the model that work in that room had already happened, so a new firing could report the last firing's findings as its own.

A routine reads the same bounded action summaries from its own earlier runs under “Routine history.” Each line carries the action's UTC timestamp and agent run ID. The summaries are enclosed as data and keep the existing treatment of outside and confidential results. The current firing gets its tool results through its own transcript. A previous firing's record and the report destination's conversation still provide context for comparison.

Regular chat and code sessions keep their recent-actions framing. The routine ledger and storage are unchanged.
