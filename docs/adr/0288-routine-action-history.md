# 0288. A routine reads earlier actions as history

- Status: Accepted
- Date: 2026-12-09
- Amends: [0053 §4 and §7](0053-routines-unattended-work.md)

The routine's own room is reused across firings. The conversation's “Recent actions” framing told the model that work in that room had already happened, so a new firing could report the last firing's findings as its own.

A routine reads a bounded history of earlier actions. Each line contains the action's UTC timestamp, agent run ID, tool name and outcome. A stored result or free-text run record can combine sources whose permissions change independently. The engine cannot recheck those sources from these records, so it leaves their content out of later prompts, including continuation checks. A prior firing contributes only its ID, date and reporting status. The current firing gets its own tool results through its transcript and can check the sources with its current permissions.

Regular chat and code sessions keep their recent-actions framing. The routine ledger and storage are unchanged.
