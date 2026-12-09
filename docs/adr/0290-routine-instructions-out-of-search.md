# 0290. Keep routine instructions out of message search

- Status: Accepted (built)
- Date: 2026-12-08
- Amends: [ADR 0017](0017-search-and-context.md) (search), [ADR 0053](0053-routines-unattended-work.md) (routine briefs), [ADR 0123](0123-search-filters.md) (message filters)

## Context

A routine's prompt is stored as a trigger message on every run. The index treated each copy as a conversation message, so a routine searching for a phrase in its own instructions could fill the whole result with its previous firings. Older versions wrote those triggers where the routine reported, which also crowded out results for people searching there.

## Decision

Exclude server-written routine instructions from message indexing. The writer skips their indexing jobs, and the message document builder also rejects them when a pending job or an explicit reindex reads them. Identify today's brief by `meta.routineBrief` and older triggers by the routine and firing IDs written on behalf of the creator. Routine reports, reminders and people's messages remain searchable, including when their text is identical.

Keep the stored trigger and its metadata for the run to read. Search continues to apply the same visibility and kind filters to the documents that remain.

## Upgrade

A periodic worker sweep removes existing Postgres index entries for those sources. The historical pass reads up to 500 message documents per transaction in source-ID order using the existing unique index. Each source lookup uses the workspace, message ID and source timestamp to restrict the lookup to its message partition. A checkpoint in `server_tasks` commits with each batch. Competing workers serialize on that row, and failed batches retry with backoff from the last committed page, including after a restart.

The indexer marker is null for rows present when the column is added and for documents written by the fixed indexer. The database defaults it to true for new documents from earlier releases, whose inserts omit the column. After the historical pass, sweeps use a concurrent partial index to examine only marked message documents. Each batch deletes routine instructions and clears the marker on retained documents. A rollback can therefore write documents again without restarting the historical scan. The sweep makes no embedding calls.
