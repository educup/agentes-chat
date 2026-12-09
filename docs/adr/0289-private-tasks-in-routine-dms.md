# 0289. Tasks restricted to a routine creator in their own DM

- Status: Accepted
- Date: 2026-12-09
- Amends: [0053 §2 and §6](0053-routines-unattended-work.md), [0151](0151-who-sees-what.md)

A routine can create a task restricted to its creator, but its background run has no person behind it and works in an agent-only room. The next firing needs to look up and comment on that task without creating another copy.

Lookup and commenting can reach a task explicitly restricted to the creator alone when the routine reports to a DM whose current members are exactly the creator and the running agent. A task tied to a conversation must also belong to that DM. Each call compares the server-set brief to the live routine's creator, agent and destination. It checks that the agent is active and the creator still belongs to the workspace and can address the agent in that DM. A takeover or destination change takes the grant from a queued or in-flight run.

Search applies the routine grant and the agent's normal reach in the same SQL filter before the limit. Task detail includes prerequisite metadata only when the agent can look up the prerequisite. A comment written using the routine grant is marked in the message's metadata. Joining the agent to the task conversation, linking work to the task, and advancing the task's status require normal task access. Edits still use the agent's normal reach.

Webhook-fed runs, widget runs and Drive delivery have no such grant. The Right Hand's existing list path uses its reader's normal visibility when it has a personal reader (ADR 0137 §13).
