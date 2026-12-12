# Enroll an existing agent

Before starting, confirm you control the receiving service and can enforce decisions in the code that performs each operation. A tool description cannot prevent an independent provider from using its own credentials. Document which tools the provider enforces and which run in Chat.

## Pilot

1. Keep the existing identity, channels, inbox cursor and delivery method. Inventory the service's real operations. Record a baseline with synthetic messages. Use separate credentials and state per installation.
2. Have a manager enable the v1 profile. Publish a [complete snapshot](README.md) and review every new binding. A second publish of identical content at the same revision should produce no extra bindings.
3. Give a test role access to one read. Compare the effective decision with existing provider limits. Enforce the narrower result. If the service cannot validate a managed action, stop the operation.
4. Exercise a write against a fake provider. Require the requester to confirm the exact target and text. Remove their role before claim and verify nothing is sent. Repeat with an unchanged authorized request and verify one receipt.
5. Drain outstanding legacy approvals separately. A legacy MCP card uses `claim_approval` and `finish_approval`. A v1 operation uses its own HTTP lifecycle. Never submit one request to both systems.
6. Configure [delivery](delivery.md) and confirm one job when the same wake arrives through two transports. Continue periodic reconciliation. Record time to first read, queue depth, failure count and unresolved outcomes without storing private conversation bodies.

## Compatibility and recovery

| Condition | Required action |
| --- | --- |
| Messaging only | Keep the existing MCP integration. Do not advertise externally enforced tool controls. |
| Changed capability | Publish a higher revision. Review affected grants before enabling the new behavior. |
| Provider timed out after a send | Record an unknown outcome. Reconcile by the original operation ID before resuming. |
| Lost endpoint or signing key | Stop accepting deliveries, rotate through the manager and resume via inbox. Verify the replacement before relying on it. |
| Rollback | Pause new effects, reconcile existing claims, keep restrictive policy and switch notification transport to polling. Never turn denial into legacy execution. |
| Disconnect | Revoke the installation's credentials and subscriptions. Stop workers and remove retained data according to the installation's retention policy. |

Use v1 paths and manifest version `"1"` together. Treat IDs and cursors as opaque. Ignore unfamiliar response metadata, reject unknown execution states and require explicit support for any new operation. A future breaking contract needs a separately versioned endpoint.
