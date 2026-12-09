# 0284. In-chat event triggers for routines: a message or a reaction in chosen channels

- Status: Proposed
- Date: 2026-12-09
- Code: `packages/engine/src/routine-chat.ts` (filters, matching, loop and privacy checks, limits, the week's preview), `packages/tokens/src/routines.ts` (`CHAT_LIMITS`, `regexRefusal`, the editor check), `packages/db/src/schema/work.ts` (`routine_chat_watches`, `routine_chat_receipts`, migrations 0415 and 0416 on the fork’s integration branch), the job `routine.chat_event` queued by `insertMessageWithRuns` (`messages.ts`) and by `addReaction`/`addAgentReaction` (`context/feedback.ts`), the trigger in `routines.ts` (`ROUTINE_EVENTS`, `resolveTrigger`, create, update, duplicate, delete), the agent tools `create_routine`/`update_routine` (`schedule-tools.ts`), `POST /api/app/organizations/{orgId}/routines/chat-preview` (`apps/server/src/routes/app/routines.ts`); apps: `packages/client/src/lib/routine-chat.ts`, `apps/web/src/components/ChatRoutineFilters.tsx` in `RoutinesPage.tsx`, the phone's `apps/mobile/src/features/routines/ChatFilterFields.tsx` in `RoutineForm.tsx`

## Context

A routine fires on a schedule, a webhook call (ADR 0106), new mail, a connector's event (ADR 0130) or one of the events in `ROUTINE_EVENTS`, never on something said in the workspace itself. Teams ask for exactly that: "when someone posts an incident in #support, open a task and summarize it", "when a message in #sales mentions a customer, look them up", "when someone reacts 🚨 to a message, escalate it". Today people get there with a routine that polls a channel on a schedule, which costs runs when nothing happened and answers late when something did.

The decision was first written as a later phase of the personal agents' design on EducUp's fork; it applies to any routine, so it is decided here on its own.

## Decision

### 1. Two triggers

- `chat.message`: a message posted in chosen channels. Filters: the channels (1 to 20, required); the author's kind (`person` by default, or `agent` or `any`); particular people; words it contains (any of them, without case or accents) or starts with; a regular expression; and mentions (a person, an agent, a role's people, or the routine's own agent).
- `chat.reaction`: a reaction added in chosen channels. Filters: the emojis (one or more), the channels, who reacted (as the author's kind above, people by default), particular people, and whose message it is on (anyone's, or the routine's own agent's).

Both are `{ type: "event", event, chat }` in the API, as a GitHub pull request event carries `github`: the filters are stored on the routine (`routines.event_filter`), so every view, copy and undo of a routine keeps them as it keeps any event's.

### 2. Found by index, matched in a job

`routine_chat_watches (org_id, routine_id, channel_id, kind)` holds one row per routine and channel it listens to (`kind`: `message` or `reaction`), written with the routine after checking quota under the workspace’s watch lock. Creation, editing, copying, deletion and undo update the routine and its watches in the same transaction. Deleting a source channel frees its watches in the transaction that marks it deleted. The matcher also checks that the current trigger still names the channel. The statement that writes a message queues `routine.chat_event` only when its channel has a `message` watch (an indexed `exists`), so a channel nobody watches costs nothing more; a reaction does the same with a `reaction` watch. The job reads the watching routines, checks each one's filters and fires the ones that match through `queueEventRun` (ADR 0053 §6.3): one run at a time, an event arriving while a run waits joins it, bursts gathered into the next run with the newest 10 events kept by source insertion time, with PostgreSQL microsecond precision, using the message or reaction ID only for exact ties. Older events are counted, even if their jobs arrive late. Runs store only source references and a count of events older than the newest ten. The outside-content envelope, `<external_data source="chat">`, carries fresh source text and attribution, newest first, and counts events omitted by the 8,000-character envelope budget or the source checks. It keeps the newest event even when that event’s text must be shortened. Chat event identities live in indexed receipts with seven-day expiry and daily cleanup. An event older than seven days is too old to queue. A reaction has a new identity each time it is added, and its exact insertion must still exist.

The watchers are read fresh by that job rather than cached per channel: the job runs only where a watch exists, and a fresh read means an edited or paused routine is heard at once.

### 3. No loops

- Never the routine's own agent's messages or reactions.
- Never anything a routine's run wrote or started: the job walks the message's chain (`messageRoot`, ADR 0053 addendum of 2026-10-31) and skips a chain that roots in a routine's run or report. Every chat-triggered run is a routine's run, so a run a chat trigger started, and anything that run woke, never fires another chat trigger. A routine's brief, its posts and the server's own lines (notices, cards, a run's "one moment" line) are skipped by their marks before that.
- Plain reminders root in routine output even without a backing agent run. Integration app messages and agent work rooted in them never fire in-chat triggers. An app can repost routine output at any time, and the server cannot distinguish an uncorrelated repost from a new message. Excluding the entire class closes that automated path regardless of delays, channels or intermediary apps. Messages relayed under a person's identity, including connected-app posts via MCP, and agent work rooted in them are excluded under the same policy. Other person messages qualify only when the message carries their own words (ADR 0250). People can still react to an app message. The API reads existing `app`-only filters, which match zero events. The web and phone editors explain the exclusion and require an eligible author to save the trigger. Creating, updating or copying an app-only trigger is refused.
- Other agents' messages only when the trigger asks for `agent` (or `any`) authors, and then only below `AGENT_CHIME_IN_MAX_HOP` (2), so agents' routines can't ping-pong. An agent's reaction counts with its run's hop and chain (a reaction the router adds counts with the message it reacted to), and a background run's never counts.

### 4. Privacy

- Channels only (`channels.kind = 'channel'`): never a DM, a task's, a file's or a code session's conversation.
- Never a confidential thread (ADR 0190): neither a message whose flag says so nor one in a thread with its row.
- A routine hears only channels both its agent and its creator read: its agent a member, its creator able to read it (`requireChannelAccess`) and, for a private channel, a member (an administrator reads private channels by role, which is not enough to have their words go to a routine). Checked when saved and again, fresh, at every match: a creator who left the channel stops their routine hearing it.
- Before a queued routine starts and again when its agent builds or resumes model context, each retained reference is checked against the current routine, its creator, agent and their access, the current filter, and the message, thread and reaction rows. A run with no eligible source is skipped. The source block is rebuilt when needed and omitted from the stored agent transcript. Before the first model or computer turn, the transcript records a fingerprint of the source versions and the rendered block. On resume, a changed or missing fingerprint ends the run before it can reuse past turns, including the CLI session that may still hold revoked text. Any approved action awaiting execution in that run gets a terminal did-not-run result with the source-change reason, published to the approval card and inbox. Older rows migrate to references where the source identity is known.
- Preview applies the same source and provenance checks using the viewer as creator, including the agent’s membership and the viewer’s own membership for a private channel. Unavailable channels return the same error without their names.

### 5. Limits

- At most 60 chat starts in a rolling hour per routine. A start is recorded when the background agent run is created or the reminder is sent. The transaction that starts it locks the routine and checks the timestamps of actual starts. A delayed job comes back when a slot opens, while incoming events can still join its queued run.
- At most 10 routines listening to one channel and 200 watches (a routine and a channel) in a workspace; a deleted routine frees its places, a paused one keeps them.
- The server compiles a case-insensitive [RE2JS](https://github.com/le0pard/re2js) program for regex validation and matches using the same engine in live jobs and preview. This MIT-licensed, dependency-free JavaScript implementation of RE2 runs in linear time in the input for a fixed program and needs no native build. It is imported by the server engine only and adds no app or locale bundle code. Patterns stay within 200 characters and 512 compiled instructions, with repeat counts at most 100. Nested repeats, lookarounds and backreferences are refused. A pattern runs over at most 4,000 characters.
- Words, people, mentions and emojis: 20 each; a word up to 100 characters.

### 6. Who sets them, and the editor

Who manages an agent’s routines can create one (ADR 0085). To change a chat trigger, report destination or report policy on an existing routine, the manager must be its creator or take ownership after fresh source validation. The web editor and its phone twin show, under the event, the channels the person is a member of, whose messages, the words, the regular expression with its problem said as it is typed, the mentions or the emojis, and "would have fired N times last week": the channels' last 7 days read with the same filters (at most 5,000 messages or reactions), leaving out what routines wrote and agents past the hop limit. Both editors show when the scan reaches its cap. It is a close count, not a replay, and bursts merge, so a routine runs at most that many times. The agents' tools take the same trigger with channels by name and people, agents and roles by handle. They resolve names within the channels that the requester and selected routine agent may watch, before resolving people or mentions.

## Consequences

- A routine can answer what happens in the chat within seconds, without polling, and a channel nobody watches pays nothing for it.
- What people write in a channel can now reach a model through a routine set up by someone else in that channel; it is the same reach a mention of that agent has there, and only for channels its creator is in.
- A message's write statement has one more indexed `exists`, and each matching message costs a run on the agent's budget or key, as any routine's.
- Agents' messages fire only routines that ask for them, and never past the hop limit, so a pair of agents' routines cannot keep each other running.
