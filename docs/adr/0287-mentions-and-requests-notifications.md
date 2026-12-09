# 0287. Only mentions and requests on my devices

- Status: Proposed
- Date: 2026-12-08
- Extends: ADR 0071 §8 and ADR 0172

## Context

The individual categories can quiet replies, threads and routines, but direct messages share a switch with mentions. Someone who wants alerts only when mentioned or needed has no single choice.

## Decision

- Add one option per person per workspace to the existing notification settings. While on, a mention of the person or the group they are in, an explicit mention in DM prose, outside code, whole-paragraph quotations and links, a task assigned to the person, or a request waiting on them can alert them. Active DM recipient IDs are resolved at send time, so changing a handle before delivery has no effect. An explicit mention in an ordinary agent DM reply adds an inbox row only while this mode is on. Ordinary messages, replies and background activity still appear in the inbox when they did before. Requests use the same `waiting` flag as the inbox, including agent questions and approvals.
- Store the option under `mentionsAndRequestsOnly` in the existing member preferences. It starts off. Switching it off restores the person's individual category settings.
- The server makes the same decision when publishing the realtime `alert` flag, scheduling push and delivering queued push jobs. In this mode, a new team-watch problem can push and raise a grouped desktop banner once per event key. With the mode off, the grouped row still returns unread with its previous delivery rules. Other grouped updates follow their existing delivery rules. A text-only update stays quiet. The phone and browser settings use the same API. The desktop app uses the server's web settings and the same alerts.
- This preference controls device alerts. Conversation and thread mutes still determine unread and follow behavior. Email for account or workspace workflows has its own delivery rules.

## Consequences

The workspace member JSON accepts one more boolean. Older servers still expose their existing category settings to newer clients.
