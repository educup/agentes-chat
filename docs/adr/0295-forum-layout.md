# 0295. Forum layout for a channel

- Status: Proposed
- Date: 2026-12-11
- Builds on ADR 0005, 0134, 0190, 0250, 0251, 0281 and 0283

## Decision

Migration 0446 adds a layout to normal channels. It defaults to chat. A channel manager can switch layouts without moving messages or changing membership. The old forum channel kind remains unused. A post is a top-level message with server-written `meta.forum`. Its ID is the thread root. Earlier chat history stays available through the ordinary message API. Forum lists select tagged roots before pagination and reuse the channel reader, thread summaries and message visibility filters. The search document uses the title and ordinary body, subject to the same confidentiality and deletion checks.

The app reads and writes `/api/app/organizations/{orgId}/channels/{channelId}/forum/settings` with GET and PUT. Only managers see rules or change settings. GET and POST on `/posts` under that forum list and create roots. PATCH on `/posts/{postId}` changes the board and returns the updated message. People with posting permission can triage posts. A forum pin orders the board independently of the chat pin collection. Assignees must belong to the channel. An accepted solution must be a shared, live reply in the same thread. Reopening clears it. Board columns are open, in progress and resolved. A metadata update sends the existing message again without announcing new activity. Replies use normal thread posting, unread and notification behavior.

## Automation

When templates exist, a person creating a post selects one and provides its required fields. Unknown fields are rejected. An integration has its own fixed input contract. Rules match one event (created, updated, replied or resolved) and all specified tag, priority, status and template conditions on the original event snapshot. Actions add a tag, set priority, assign a channel member, change local status or ask a workspace agent in the channel. Matching rules run once, in order, without chaining. Rules lose authority when their editor loses channel management or posting access. Agent selection also checks permission to call agents, requires channel membership and selects at most two distinct agents. Normal message routing checks the speaker and agent audience. An update that asks an agent posts a marked automation line with relayed origin. Agent output and automation lines cannot retrigger reply rules.

## Integrations

An app with posting access uses PUT on `/api/v1/channels/{channelId}/forum/posts/{externalId}` with title, content, tags, priority (normal or high), status (open or resolved) and HTTPS external_url. The result contains post_id and channel_id. POST to the same URL plus `/replies` takes content and idempotency_key and adds reply_id to the result. Both accept up to 8,000 characters of content. A transaction claims a digest per app, channel, external ID and optional reply key. Retries reuse the message. Identical source snapshots leave local triage alone. A changed snapshot retains assignments, pins, discussion and in-progress work while the source remains open. The source can reopen a resolved post. Claims survive message deletion to avoid recreating removed posts and disappear with the app, channel or workspace reset.

Only an explicit human action requests external resolution. A transaction marks the post pending and enqueues `forum.resolve_requested`. The job checks the actor, app grant, source, current request and confidentiality again. Standard Webhooks signs the event containing type, channel_id, post_id, external_id and actor_id. The request ID stays constant on delivery retries. A successful HTTP response acknowledges receipt. Only a subsequent PUT from the source with resolved status confirms completion. An unavailable webhook prevents the original request. A permanently failed delivery leaves the request pending for reconciliation.

External agents can attach up to four labeled HTTPS links to `reply_to_message`. Links cannot carry credentials, a query or a fragment. A link opens a preview. The destination must authenticate the person, authorize the specific operation and target, and require explicit confirmation before making a change. A link click and arbitrary chat text grant no authority.
