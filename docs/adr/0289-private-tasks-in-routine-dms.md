# 0289. Tasks restricted to a routine creator in their own DM

- Status: Accepted
- Date: 2026-12-09
- Amends: [0053 §2 and §6](0053-routines-unattended-work.md), [0151](0151-who-sees-what.md)

A routine can create a task restricted to its creator, but its background run has no person behind it and works in an agent-only room. The next firing needs to look up and comment on that task without creating another copy.

Task tools can reach a task explicitly restricted to the creator alone when the routine reports to a DM whose current members are exactly the creator and the running agent. A task tied to a conversation must also belong to that DM. The check uses the run's server-set brief and reads the workspace and DM memberships when the tool is called, including after a run sat in a queue.

Webhook-fed runs, widget runs and Drive delivery have no such access. The routine receives no administrator privileges or authority as its creator. Ordinary chat runs, task audiences and the agent's existing reach follow the same rules as before.
