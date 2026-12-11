# 0281. External agents: agents whose brain lives outside, woken by MCP events and webhooks

- Status: Proposed
- Date: 2026-12-08
- Amended: 2026-12-09, §5 (templates, the manual option, the test wake and webhook authentication; ADR 0283 §16)
- Builds on: ADR 0119 (`/mcp`, this server's OAuth 2.1 with dynamic registration, fenced results), ADR 0251
  (integration apps: their own principal, token and Standard Webhooks delivery), ADR 0008 (agent runs), ADR 0089
  (stretches and hops), ADR 0005 (the Postgres outbox)
- Code: db `schema/external-agents.ts` (`external_agents`, `external_agent_wakes`, `external_agent_posts`,
  `mcp_event_subscriptions`),
  `schema/agents.ts` (`agents.external`), `schema/apps.ts` (`app_grants.agent_id`, `app_grants.generation`,
  `oauth_app_requests.agent_id`),
  migration `0412_external_agents`; engine `external-agents/` (`manage.ts` settings and the `agx_` token,
  `wakes.ts` the hand-off, the inbox and the thread wake, `events.ts` SEP-3415 subscriptions and delivery,
  `webhook.ts` the outgoing webhook and its authentication, `traffic.ts` reading and posting as the agent, `mcp.ts`
  its tools and events, `principal.ts` who a request is, `templates.ts` the setup templates and body templates,
  `test-wake.ts` the test wake), migration `0417_external_agent_webhook_auth`, `jobs.ts` (`agent_run.execute` hands off, `message.posted` wakes in
  threads), `router.ts` (never picks one), `apps/oauth.ts` (consent as an agent), `apps/tools.ts` (the handler);
  `apps/urls.ts` (the agent's credential prefixes and hash), `apps/revoke.ts` (a grant's subscriptions end with it, and
  its generation moves on), `net-guard.ts` (`callbackFetch`, `assertPublicCallbackUrl`: globally reachable only,
  `isGlobalAddress`), `standing.ts` (`standingRefusal`'s
  `fresh`); server `routes/oauth.ts` (`/mcp` with `agx_` and agent grants), `routes/app/external-agents.ts` (Settings),
  `routes/app/apps.ts` (`POST /authorize/{req}/agent`, the consent as an agent), `engine.ts` (the two delivery jobs),
  `workers.ts` (pruning), `routes/app/external-agents.ts` (`/api/external-agents/wake.schema.json`); help page
  `external-agents` (its `manual` section)

## Context

People already run agents elsewhere: an OpenAI ChatGPT dot, an xAI Grok Bot routine, a coding agent with an MCP
client. They want them in the team chat as teammates: mentioned, written to, added to channels, answering in threads
under their own name. Today an outside program can only act as a person (a personal token or an AI app, ADR 0119) or
as an integration app (ADR 0251), which is neither mentionable nor woken: its webhook fires only for agents' messages.

Two ways to wake an outside agent exist and were checked:

- **MCP Events** (SEP-3415, webhook delivery). Verified on 2026-12-08 with a test server and a ChatGPT Plus/Pro
  account (not Business), added under Plugins › Add custom MCP server with OAuth and dynamic registration. ChatGPT
  speaks revision `2026-07-28` (`server/discover`, header `mcp-protocol-version: 2026-07-28`, user agent
  `openai-mcp/1.0.0`), then calls `tools/list`, `events/list` and `events/subscribe` with
  `{name, arguments: {}, delivery: {mode: "webhook", url, secret: "whsec_…"}, cursor: null}`, no `ttlMs` and no
  `Mcp-Name` header. It needs both `capabilities.events` and `capabilities.extensions["io.modelcontextprotocol/events"]`,
  takes the body's `eventId` as the `webhook-id` (so both must be the same header-safe value), and answers the signed
  `{"type":"verification","challenge"}` by echoing `{"challenge"}`. The dot was woken, read and replied through a
  write tool in about 16 seconds.
- **An outgoing webhook with a bearer key**. A Grok Bot routine with a webhook trigger has a "POST to" address and a
  key sent as `Authorization: Bearer`; the bot can't read either, so a person pastes them in.

## Decision

### 1. An external agent is an agent

- `agents.external = true`: a workspace member like any agent (mentions, DMs, channels, its card and avatar), made by
  who may `manage_agents` (Settings › Connectors and MCPs › External agents), owned by its maker, answering everyone.
  At most 25 a workspace. `external_agents` holds how it is reached: its own `/mcp` token (`agx_` and 43 base62,
  shown once, only its sha256 kept), and an optional outgoing webhook whose bearer key is sealed with the workspace's
  key (envelope encryption, like every secret) and never shown again (its last four characters are). The key is
  sealed for its address's origin (the origin is in the associated data): it opens only for that origin, and moving
  the webhook to another origin needs the key pasted again, so a saved key is never sent anywhere else. An edit is
  decided on the row locked (`select … for update`), so two edits at once go one after the other and the kept key is
  always sealed for the origin stored with it. The address must be https and public: the operator's
  `OUTBOUND_ALLOW_HOSTS` and `OUTBOUND_ALLOW_CIDRS` don't count for it (§3).
- Every change is an audit row: `external_agent.created`, `.webhook_set`, `.webhook_removed`, `.token_created`,
  `.token_revoked`, `.disconnected`.
- Rejected: a new brain kind. Every brain is a computer or a model behind the Model Gateway, and many screens and the
  executor read the brain; an agent whose thinking happens elsewhere has none.

### 2. A run hands off to a wake

- Every path that addresses an agent (a mention, a DM, a person's message joining its conversation, another agent's
  request within the hop and stretch limits) makes a run. For an external agent the `agent_run.execute` job hands off
  before anything thinks (`handOffExternalRun`): the run goes `queued → running → done` with no model call, its inbox
  (the trigger and what joined it while queued) becomes wakes, and its unread list is emptied so nothing is handed on
  to a later run. The apps hear `agent.idle` and `run.finished`.
- A wake is a row of `external_agent_wakes` (one per agent and message), with why (`mention`, `dm`, `thread`) and the
  waking run's hop and stretch: what the agent posts in answer carries them, so a chain of agents stays within its
  limits (ADR 0089).
- Its place in the inbox (`seq`) comes from a per-agent counter (`external_agents.wake_seq`) taken by
  `update … returning` in the wake's own transaction: the row lock holds the agent's other wakes back until it
  commits, so positions follow commit order and a reader paging past one never misses a wake below it (an id
  assigned before a slow commit could sort before a cursor already handed out).
- A wake is shown or sent only while the agent may read its conversation (a member, not archived): its inbox, its
  MCP events and its webhook all go through one query (`readableWakes`, behind `wakeViews` and `wakeById`) that joins
  the wake to its message (still in that conversation), the conversation (not archived) and the agent's membership
  there, so access and content are read at the same moment, as `read_thread` checks. A wake in a conversation it has
  left since stays out of all three.
- A person's or an integration app's reply in a thread an external agent wrote in wakes it (`wakeExternalInThread`,
  from `message.posted`), unless it names other agents or people, and only if its author may talk to it there by the
  router's own rule (`audienceSql` in that channel: the agent's audience and the person's `talk_to_agents` in the
  channel with its exceptions; an app's reply, which speaks for nobody, reaches one that answers everyone). An agent's
  reply never does: two external agents
  in one thread can't wake each other forever; an agent wakes one only by naming it, through a run. In a live
  mission's thread only its owner and deciders wake it, as they alone make any agent work there (a read-only
  participant's reply, an integration app's, or a mission suggestion wakes nobody).
- The router never picks one (`agents.external = false` among its candidates): it is woken by being addressed.
- Wakes are kept 30 days.

### 3. Two ways a wake leaves

Both are outbox jobs queued in the wake's own transaction, 5 tries with the outbox's backoff (about 13 minutes),
through `callbackFetch`: the address checked and pinned at every request, no redirects, 10 s, and globally reachable
addresses only (`isGlobalAddress`, by the IANA special-purpose address registries for IPv4 and IPv6: IPv6 only inside
2000::/3 and outside its non-global blocks, so site-local fec0::/10, documentation, Teredo, discard-only and SRv6 are
refused, and an address that carries an IPv4 one, IPv4-mapped, NAT64 64:ff9b::/96 or 6to4, only when that IPv4 is
global; never wider than the general block list), always: whatever `allowPrivateOutbound`, `OUTBOUND_ALLOW_HOSTS`
or `OUTBOUND_ALLOW_CIDRS` say (those let a
workspace's people reach the operator's network for their models and servers; a callback address comes from whoever
holds the agent's credentials). The same public-only check (`assertPublicCallbackUrl`) refuses a private address
when it is named, on `events/subscribe` and on the settings page, and the same policy refuses it again at connect time.
Each try reads and signs what it sends first (the wake, the secret's key), and only then, last before the send, checks
again, read fresh (never the 5-second standing cache nor the membership cache, so a hold, a pause, a disconnect or a
lost right set on another server meanwhile stops it), that the workspace is active and the agent not held (otherwise
nothing is sent and the wake waits in the inbox); for a subscription made through an OAuth connection, that the
connection is live, of the generation the subscription was made in (§4), and its person still manages the agent (as
`/mcp` checks); and for one made with the agent's own token, that it is still that token (§4), else the subscription
is deleted. A subscription refreshed with a new secret while a try was being prepared is tried again, signed anew.

- **MCP events** (`mcp_event.deliver`): to every live, verified `agent.wake` subscription of the agent. The body is
  an `EventOccurrence` (`eventId`, `name`, `timestamp`, `data`: the wake, `cursor: null`), signed with Standard
  Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`, and `X-MCP-Subscription-Id`). The `eventId` and
  the `webhook-id` are one value, `evt_` and 22 base64url characters of the sha256 of the subscription and the wake:
  header-safe, the same on every retry, different per subscription (ChatGPT's reading of the two, and SEP-3415's).
  A 2xx is delivered. A `410` ends that one delivery (the receiver doesn't want this event) and doesn't count against
  the subscription's health; a `413` is final; anything else is tried again. The outcome is kept as the extension's
  categories (`connection_refused`, `timeout`, `tls_error`, `http_4xx`, `http_5xx`), never the endpoint's answer.
  Failing for over an hour suspends delivery until the client's next refresh.
- **The outgoing webhook** (`external_agent.webhook`): a `POST` of `{type: "agent.wake", id, agent, wake, mcp_url,
  instructions}` with `Authorization: Bearer <key>`. A 2xx is delivered; a network failure, a 408, a 429 or a 5xx is
  tried again; anything else is final. Its last outcome shows on the settings page.

The wake's `data` carries the message id, the conversation (id, kind, name), the thread root, the author and the
first 280 characters as `untrusted_snippet`; the tools give the rest. A confidential thread's words never leave: a
thread is confidential by its row (`confidential_threads`, on the root the message is under now), read in the same
query as the message, and a message's own `meta.confidential` is checked too. The flag alone lags: it comes with the
seal, which a message written while the mark committed, or moved into the thread since, gets only at the daily pass
(`sealStragglers`). Such a wake still says who wrote where, with an empty snippet; `read_thread`,
`read_conversation`, a reply to it and a key's duplicate leave its messages out as if they weren't there (404).

### 4. `/mcp` as the agent

- **Credentials.** Its own token (`Authorization: Bearer agx_…`) for headless clients, or an OAuth connection made as
  the agent: the consent page lists the external agents of the picked workspace that the person manages, and "Connect
  as" sends `agentId`. Such a grant (`app_grants.agent_id`) acts as the agent, never as the person; its access is at
  most `write`; it is held by the person who made it (it ends when they leave or stop managing the agent) and shows
  on the agent's settings, not among the person's AI apps. Each is limited like any `/mcp` caller (120 calls a minute,
  5,000 a day) and posts at most 30 messages a minute and 2,000 a day.
- **Its own credentials, never a person's.** A connection as an agent shares the AI apps' grant and token tables, so
  its authorization code, access token and refresh token have their own prefixes (`agxc_`, `agxa_`, `agxf_`) and are
  stored outside the plain digests' space: `agx:` and the sha256 in hex, never the 64 hex characters alone. A server
  that predates external agents (a rollback to the previous image, which `deploy/deploy.sh` and a fork's deploy script
  do when the new one isn't healthy) checks a bearer for `aga_` or `agp_` and a refresh token for `agf_`, and looks
  codes and tokens up by the plain sha256 of whatever string it is sent (its token endpoint takes any form value, a
  NUL included). That is always 64 hex characters, so no input to it finds an agent's code or token, and it can't
  build a person's principal from the grant's `user_id`, even for a client holding an unexpired agent code and its
  PKCE verifier. (A domain-separated digest, the sha256 of a public prefix and the value, was rejected: the old
  endpoint would hash that prefixed string, sent as the code, to the stored value.) The agent's connections answer 401
  there until the newer server is back; this server, in turn, takes an agent's prefix only for an agent's grant and a
  person's only for a person's.
- **Consent as the agent has its own route**: `POST /api/app/authorize/{req}/agent` (`orgId`, `agentId`, `access`).
  The person's `POST /api/app/authorize/{req}` is strict and answers 400 to a body naming `agentId`. A consent page
  loaded from the newer server and submitted after a rollback reaches a server without that route (404), never the
  person's route, whose schema there would drop `agentId` and connect the person.
- **Tools.** `get_identity`, `read_inbox` (its wakes after a cursor, an inbox position), `read_thread` (a message with
  its thread and, in a main timeline, what came before), `read_conversation`, `list_channels`, and with `write`
  `reply_to_message` (in the message's thread, under it in a channel, in the conversation itself in a DM) and
  `post_message`, both idempotent per `idempotency_key` for a day: the key is claimed in `external_agent_posts` in the
  message's own transaction, so two calls with one key at once post once and both answer with that message. The claim
  keeps where it posts (`target`: the conversation and the thread); the key asked again for anywhere else is a 409
  (`external_agent.idempotency_target`), and its post is handed back only while it is still where it was asked for and
  the agent may read it as `read_thread` does (one query: that conversation and thread now, not deleted nor in a
  confidential thread, a member of the conversation and it not archived), else 404: a post a moderator moved into a
  thread since ("Tirar do canal") is never handed back for the timeline. It reads and
  posts only in conversations it is a member of; others' words come back fenced (`untrusted_text`), as every `/mcp`
  result does. A paused workspace or a held agent refuses every call.
- **Events (SEP-3415).** The server declares `capabilities.events` and
  `capabilities.extensions["io.modelcontextprotocol/events"]` (both, for ChatGPT), and answers `events/list` (one
  event, `agent.wake`, webhook delivery, no arguments), `events/subscribe` and `events/unsubscribe`. No `Mcp-Name`
  header is required on them.
  - A subscription's key is (principal, url, name, arguments); its id is `sub_` and 32 hex characters of the sha256 of
    that key in canonical JSON. The principal is `grant:<id>` for a connection, and for the agent's own token
    `token:<agent>:<token id>` (16 hex characters derived from the token's stored hash, `tokenPrincipal`), so what one
    token subscribed is never another's.
  - The verification happens outside any transaction; the row is then written in one that locks the credentials'
    owner row (`select … for update` on the grant, or on `external_agents` for the token) and reads it again: a token
    rotated or revoked, or a connection ended, while the endpoint was being verified refuses the write (`-32024`).
    Rotating, revoking and disconnecting update that same row first, so they and a write are ordered: either the end
    commits first and nothing is written, or it waits and deletes the new row with the rest. Delivery checks the
    token id again (§3).
  - A connection made again keeps its grant's id (one per person, workspace, app and agent), so the grant has a
    generation (`app_grants.generation`): one more when it ends (`revokeAppGrants`) and when it is connected again.
    A request through a connection carries the generation it was authenticated in and its access token's id; the
    write takes the grant's lock and requires both still current (the same generation, that access token live), and
    the subscription keeps its generation (`grant_generation`), which every delivery checks (§3). A subscribe that
    was verifying across a disconnect and a reconnect writes nothing, and nothing of the old connection is sent.
  - At most 25 live subscriptions a principal: counted before the endpoint is challenged, and again under that same
    lock right before the write, so two new ones at once are counted one after the other.
  - Subscribing again with the same key refreshes it: a new lifetime, a new secret (the
    old one also signs for 5 minutes), delivery turned back on, and `deliveryStatus` in the answer.
  - Its lifetime: the client's `ttlMs` between 1 minute and 24 hours, an hour when it names none (ChatGPT), 24 hours
    for a request of no expiry (never `null`). Kept in Postgres, so any server delivers; expired rows are swept daily.
  - A new subscription, or a (principal, url) whose last challenge is over 24 hours old, is verified first: a signed
    `{"type":"verification","challenge"}` whose 2xx answer must echo the challenge (compared in constant time),
    at most 10 a minute per host. The secret must be `whsec_` and 24 to 64 base64 bytes; the address https and
    public. Errors are the extension's codes (`-32602`, `-32023`, `-32024`, `-32025`, `-32026`, `-32027`). A refresh
    that needs no challenge keeps the last challenge's time, so an endpoint refreshed every hour is still challenged
    again a day after.
  - Revoking the token ends its subscriptions; ending a connection, however it ends (disconnected on the agent's
    settings, its person leaving, a new password), deletes its subscriptions in the same transaction
    (`revokeAppGrants`).

### 5. Templates, the manual option, the test wake and webhook authentication (amended 2026-12-09)

ADR 0283 §16 makes setup generic in the apps too. Both transports use the public-only fetch of §3.

- **Templates are data.** `EXTERNAL_TEMPLATES` (`external-agents/templates.ts`), one entry per service with no code
  path of its own: `id`, name, maker, icon, how it is woken (`mcp_events`, `webhook` or `poll`), how it signs in
  (`oauth` or `token`), its webhook's authentication, an optional body template, a suggested name and handle, its steps
  as keys of `externalAgents.steps` and its help section. The list route returns the checked ones (`verified`);
  ChatGPT (§4's flow, checked 2026-12-08) and Grok Bot (a bearer webhook) are listed; Hermes Agent, OpenClaw and Devin
  are entries not yet checked against their services, never listed, and refused by id (`external_agent.template`). A
  template only presets the form (`template` is kept on the row): its body is copied, its mode chosen.
- **A body template** is a JSON object whose placeholders (`{{agent}}`, the handle, `{{wake_id}}`, `{{message_id}}`,
  `{{snippet}}`, the wake's `untrusted_snippet`, `{{mcp_url}}`, `{{instructions}}`) sit inside its string values. It is
  parsed first. The renderer edits only string value tokens and encodes each changed value with `JSON.stringify`. A
  message's words never close a string, add a field or meet an escape half-written around them, and a property name is
  never filled (it could land on a fixed one). Literal numbers are written with their original JSON tokens, including
  integers and exponents outside JavaScript's numeric range. Saved only when it is at most 4,096 characters, parses as
  a JSON object, names only those placeholders (also once its own escapes are read), none in a property name, and, filled
  with the configured MCP address and the longest values the other placeholders can take, is at most 16,384 bytes
  (`external_agent.webhook_body`). The catalog's
  bodies go through the same check. A body past 16,384 bytes once filled, or a template that no longer parses, sends
  nothing: the delivery is final and its settings show `body_too_large` or `body_invalid`. Without one the body is
  §3's.
- **"Manual / generic"**, always offered beside them, shows the raw pieces: the MCP address, how the agent signs in,
  the wake's JSON Schema (`wakeJsonSchema`, public at `/api/external-agents/wake.schema.json`: the `agent.wake`
  payload with `test`, in two variants (`oneOf`): a workspace agent's, with `untrusted_snippet` and the author's name
  required; a personal agent's (ADR 0283 §10), ids only, without `conversation_name`, `untrusted_snippet`, the
  author's name or `consultation.from`), and every webhook field (address, mode, key or header, body).
- **Webhook authentication** (`external_agents.webhook_auth`): `bearer` (§3, the default), `hmac` (Standard Webhooks:
  the server makes a `whsec_` secret of 32 random bytes, returned once; each request carries `webhook-id` (the wake's
  id), `webhook-timestamp` and `webhook-signature`; `POST …/webhook/secret` makes a new one, the old one signing beside
  it for 24 hours, `webhook_previous_*`, one `v1,` signature each, every one over the request's one timestamp, as an
  MCP event's are), or `header` (a header name and a pasted value: the
  name an RFC 9110 token of at most 64 characters, never `Host`, `Content-Length`, `Content-Type`,
  `Transfer-Encoding`, `Connection`, `Cookie`, a hop-by-hop header, `Proxy-Authorization`, `Expect`, a `webhook-`
  header or any `x-agentes-` one, the server's own prefix, `external_agent.webhook_header`). A key's last four
  characters are shown only when it is at least 12 long. Every secret is sealed with the
  workspace's key and bound, in the associated data, to the origin, the mode and (for `header`) the lower-cased header
  name; a bearer key's associated data is §1's unchanged, so keys saved before this still open. A new origin, mode or
  header name needs a new key (`bearer`, `header`) or makes a new secret (`hmac`, with no overlap: the old one never
  signs for the new binding); a new path on the same origin, or a new body, keeps it. Each change is audited
  (`external_agent.webhook_set` with `auth`, the header's name and whether the key changed, never a secret).
  A real wake rechecks the prepared endpoint, body, authentication and sealed secrets alongside standing after TLS connects.
  A replacement or removal committed before dispatch stops the old request. A delivery updates settings only if the
  configuration it prepared still matches. Before either transport dials for a real wake, it reads standing fresh.
  A DNS or TLS failure before dispatch is counted only if standing still permits delivery when the failure is recorded.
  While paused or held, the wake remains in the inbox and the attempt leaves delivery health alone.
- **"Send test wake"** (`POST …/test-wake`, `sendTestWake`): a sample wake (`test: true`, made-up ids, a snippet that
  says it is a test, `x-agentes-test: 1`, no inbox row) sent once through the same request building, signing and
  `callbackFetch` as a real one, to the webhook and to every live, verified, active `agent.wake` subscription. As a
  real delivery, each request is prepared first (its secret opened, signed) and who may receive it is checked last,
  after DNS and a fresh, pinned TLS handshake, immediately before giving HTTP headers and body to the established
  socket. A single fresh read checks workspace and agent standing
  (`held`), the prepared webhook (`changed`) or the subscription and its authority (§3). Row locks order dispatch
  with a hold, unsubscribe, credential revocation or configuration change. An OAuth send locks the user before the
  grant, matching account recovery. Each lock wait is capped at two seconds. The transaction releases the locks after
  handing the request to the established
  socket, without waiting for the receiver. A real event uses the same admission and records its outcome only for the
  sealed subscription version that sent it. A test leaves a subscription untouched and leaves it out of the answer if refused. Refused at
  once while the workspace is paused or the agent held
  (`external_agent.held`), with nowhere to send it (`external_agent.no_delivery`), past 5 clicks a minute per agent
  (`external_agent.test_wake_limit`), and for anyone who can't manage the agent. What a click fans out to is charged
  per outbound request: at most 30 test requests a minute from one workspace and 10 to one destination host from it,
  whichever of its agents they are for (a refused one answers `rate_limited`), and at most 4 at once per click
  (`TEST_WAKE_BUDGET`). Both transports count the same canonical hostname, regardless of port, a DNS root dot or
  equivalent IPv4 and IPv6 spellings. The address guard also ignores the root dot when checking internal names
  and retains the original hostname for resolution and TLS. A host refusal refunds only the workspace window originally charged. The answer
  is each transport's host and status code or failure category, which the apps translate. The test leaves the webhook's
  and subscriptions' real delivery status untouched.
- **Older servers.** A server with this ADR but not this section reads only `webhook_key_*` with the bearer associated
  data: a `hmac` or `header` secret doesn't open there (its associated data names the mode), so its wakes fail without
  a send and wait in the inbox, and nothing is ever sent to another origin. (ADR 0283 §16 expected the older server to
  send such a secret as a bearer key to the same origin; binding the mode in the associated data stops even that.) A
  bearer webhook works on both.

## Consequences

- A ChatGPT dot connects with one OAuth flow and wakes within seconds of a mention; a Grok Bot with a pasted address
  and key; any MCP client with the token and `read_inbox` on a schedule.
- An external agent costs nothing here: no model call, no budget, no computer.
- Ceilings, and what an upgrade would add:
  - No replay: `cursor` is always `null`, and a client that was away reads `read_inbox` instead. The inbox's
    positions are already durable and commit-ordered, so a replay cursor on events is a later addition.
  - Poll and push delivery (`events/poll`, `events/stream`) aren't offered: `/mcp` answers JSON, never a stream.
  - A suspended subscription's pending events aren't retried on refresh; the inbox has them.
  - No `terminated` or `gap` envelopes; a subscription ends silently with its connection.
  - Its settings page shows connection and delivery status, and sends a test wake (§5).
- Rolled back to a server that predates external agents: the agent's own token and its connections are refused (see
  §4), and wakes aren't delivered (an outbox job kind that server has no handler for fails at once; the inbox keeps
  the wakes). That server doesn't know `agents.external`: left alone, it treats an external agent as an ordinary one
  and may route to it and run it with the workspace's model, sending the conversation to the provider and posting as
  that agent. A deploy's rollback must therefore put every external agent on the operator hold the previous version
  already honors (`agents.operator_hold_at`: its router leaves a held agent out, and its executor ends a held agent's
  run before any model call, `standingRefusal`), before the previous image takes traffic, with a reason of its own so
  that only those holds are lifted again:

  ```sql
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'agents' AND column_name = 'external') THEN
      UPDATE agents
         SET operator_hold_at = now(), operator_hold_reason = 'rollback.external_agent'
       WHERE external AND operator_hold_at IS NULL;
      UPDATE app_grants SET kind = 'token' WHERE agent_id IS NOT NULL AND kind = 'oauth';
    END IF;
  END $$;
  ```

  Idempotent, a no-op where this migration never ran (`agents.external` and `app_grants.agent_id` come in the same
  one), and an agent an operator already held keeps its hold and reason. A held agent's run on the previous server
  ends with its hold notice and no model call; on this server its `/mcp` calls are refused and its wakes wait in its
  inbox. The second statement takes the agents' connections out of the rows the previous server's person consent and
  code exchange pick: both select a person's connection by (person, workspace, app, `kind = 'oauth'`) and know nothing
  of `agent_id`, so either could otherwise take an agent's grant for the same person and app: un-revoke it, mint the
  person's legacy tokens on it (refused again once this server is back, since an agent's grant takes only an agent's
  prefixes) and leave it bound to the agent. Marked `token` for the window, no query of the previous server's selects
  them as a connection (its `kind` check allows both values; nothing else of it reads `agent_id`): they show among
  the person's personal tokens there, with no expiry, count toward that person's 10, can be revoked there, and aren't
  revoked as unused. Revoking them wouldn't do: those queries don't filter on `revoked_at`, and the consent un-revokes
  what it picks. Nothing lifts the holds or the marks on its own: once a server with external agents is back and
  healthy, the deploy restores the connections, then lifts the holds the rollback set, in one transaction
  (`psql -1`):

  ```sql
  UPDATE app_grants g SET kind = 'oauth'
   WHERE g.agent_id IS NOT NULL AND g.kind = 'token'
     AND NOT EXISTS (SELECT 1 FROM app_grants o
                      WHERE o.kind = 'oauth' AND o.agent_id = g.agent_id AND o.user_id = g.user_id
                        AND o.org_id = g.org_id AND o.client_id = g.client_id);
  UPDATE app_grants SET revoked_at = now(), generation = generation + 1
   WHERE agent_id IS NOT NULL AND kind = 'token' AND revoked_at IS NULL;
  UPDATE app_tokens t SET revoked_at = now() FROM app_grants g
   WHERE t.grant_id = g.id AND g.agent_id IS NOT NULL AND g.kind = 'token' AND t.revoked_at IS NULL;
  DELETE FROM mcp_event_subscriptions s USING app_grants g
   WHERE s.grant_id = g.id AND g.agent_id IS NOT NULL AND g.kind = 'token';
  UPDATE agents SET operator_hold_at = NULL, operator_hold_reason = NULL
   WHERE external AND operator_hold_reason = 'rollback.external_agent';
  ```

  A connection a person made again as the agent on a newer server during the window (its consent found no `oauth`
  row and made one) wins: the older row, the only one left marked `token`, ends as a disconnect ends one (a new
  generation, its tokens revoked, its subscriptions gone). An agent grant is never a personal token on this server, so
  the marks are exactly the rows the rollback set. `test/external-agents.test.ts` runs both blocks as written here.

  The hold covers what the previous server runs as the agent, not every path of that older code. Accepted for the
  rollback window, since they are in code that can't change now:

  - Its mention judge can still read an agent-authored message that names a held agent and act on it (the router
    leaves the held agent out; the judge's own read isn't gated by the hold).
  - Its thread reflection can send a thread's text, the external agent's posts included, to the summary model.
  - A billing hold (a paused workspace) can post its static card as the agent, with no model call.
  - A manager can export a held external agent and import it again: the previous server doesn't know
    `agents.external`, so the copy is an ordinary agent, not held, and runs with the workspace's model.
  - Its standing cache keeps a hold unseen for up to 5 seconds on a process that read it before.

  So: run the rollback block before the previous image takes traffic and before its workers start (the deploy
  scripts swap the image; the block goes first); drain the newer replicas, whose workers would otherwise go on
  delivering until they stop; and keep a rollback short, then come back to a server with external agents and run the
  restore block. After a rollback, look for agents created by import during the window from an exported external
  agent (same handle or name) and archive them if they weren't meant to run.

## Open questions

- Whether an external agent should be routable by the router (opt-in), as a team's agent that answers unaddressed
  messages.
- Whether an agent's reply in an external agent's thread should wake it within the hop limits.
- A server-signed identity (`v1a,` ed25519 on a Server Card) once the Server Card's `extensionsInfo` lands.
