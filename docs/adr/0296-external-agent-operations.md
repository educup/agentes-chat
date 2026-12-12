# 0296. Authorize external tools per operation

**Status** Proposed. Extends [0281](0281-external-agents.md) and [0283](0283-personal-agents.md).

## Context

A service that can answer a mention may also hold credentials for a case system. Letting someone mention it cannot imply permission to send a customer a reply. Two people sharing an agent can have different roles, and access may change while someone reviews an action.

## Decision

Keep MCP for messaging. Offer a separate, opt-in [HTTP v1 profile](../external-agents/README.md) with one policy and operation history across delivery methods. A full manifest describes agent-side tools. Workspace bindings refer to existing connectors. Administrators review changes and grant access independently of publication. Keep provider credentials with the executor.

Resolve the requester from the wake and message. Apply current installation, audience, membership, resource, credential and binding limits before combining applicable rules. Deny overrides approval, which overrides allow. An absent rule abstains and no grant means denial. Settings access gives no implicit right to run a tool.

Bind approval to the exact target, arguments and revision. Recheck access at claim or execution. A webhook only prompts a read. Give one claimant a short window to start its own provider call. Execute delegated actions inside Chat. Keep a receipt independently of the conversation.

## Consequences

An integration can start with outbound polling, then add signed delivery without changing operation identities. Duplicate delivery is expected. A transaction in Chat cannot atomically include an independent provider call. Workers must persist intent, use provider idempotency and reconcile ambiguous outcomes. Chat cannot revoke credentials held elsewhere or isolate arbitrary programs on another machine.

A single permission on an execution proxy would hide the real operation. Require a separately enforceable binding for each action. A second approval store for a different transport would also allow conflicting decisions. Keep legacy approvals separate throughout [migration](../external-agents/migration.md).
