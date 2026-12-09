# 0291. An English alias for channel-wide mentions

- Status: Proposed
- Date: 2026-12-08
- Amends: ADR 0085 §14 and its addendum on judging one message to everyone

## Context

People ask for `@all` or `@todos` to announce a meeting and to ask the agents in the room for input. `@todos` already notifies people and can ask agents for an answer, but `@all` is missing. A person posting through a path with no judge could also start every eligible agent on an announcement.

## Decision

- Accept `@all` as an alias in every locale. The composer and the message still use the reader's existing localized word. Broadcasts require the sender's `mention_everyone` permission and follow ADR 0085's conversation scope. Mentions of people still use the inbox and device notification preferences, and posting uses the usual send limits.
- Reserve the broadcast words for new person and agent handles. Existing handles, including an agent's previous handles, keep their precedence in their workspace. Autocomplete gives an exact legacy handle priority. The server stores the accepted aliases in `meta.everyoneWords` so the clients can render a direct mention next to a broadcast. Older messages use the original flag alone. An occurrence in a quote block, a paragraph consisting only of a quotation, code, a link, an email address or a package scope does not broadcast. Messages over 8,192 characters are rendered as usual, with active mentions disabled to bound synchronous parsing. The send path reuses the resolved handles through routing and storage. The server uses the renderer’s block and inline tokens, and legacy message metadata recognizes only the original localized aliases. If a legacy handle holds the current locale’s word, a free typed alias can still be offered.
- When a judge is available, keep the existing one, each or none decision for the agents that can answer the person in that conversation. When no judge is configured, make the broadcast an announcement. People still hear it, and an agent named explicitly can still answer. A broadcast answers a pending question only when it explicitly mentions the agent or replies to it. An agent's own message cannot broadcast.

## Consequences

The phone still uses its existing Markdown parser. In code-like list continuations, multiline inline code, wiki links and quotes indented with a nonbreaking space, its highlighting can differ from the web. The server follows the web rules for delivery and routing.

- There is no schema migration. The same author permission, message deduplication and notification delivery path handle both aliases.
