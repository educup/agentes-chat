# 0288. A routine reads earlier actions as history

- Status: Accepted
- Date: 2026-12-09
- Amends: [0053 §4 and §7](0053-routines-unattended-work.md)

The routine's own room is reused across firings. The conversation's “Recent actions” framing told the model that work in that room had already happened, so a new firing could report the last firing's findings as its own.

A routine reads a bounded history of earlier actions. Each line contains the action's UTC timestamp, agent run ID, tool name and outcome. A stored result or free-text run record can combine sources whose permissions change independently, so later prompts omit their content. A prior firing contributes its ID, date and reporting status. The current firing gets its own tool results through its transcript.

Before reading a report destination, the engine compares the firing with the live routine's creator, agent, and destination and checks the current right to read it. A takeover, retargeting, or loss of access can leave a queued firing without that history. The continuation checker can use a report already posted there to recognize an unchanged blocker. It receives the prior routine run ID, the ledger's report message ID, and the message as data, after verifying the report still exists and the current firing may read it.

Regular chat and code sessions keep their recent-actions framing. The routine ledger and storage are unchanged.
