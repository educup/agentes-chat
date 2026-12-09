# How `next` differs from upstream

What EducUp's `next` changes compared with [agentes-chat/agentes-chat](https://github.com/agentes-chat/agentes-chat) `main`, and why. Each entry says what upstream does by default, what we changed, and where the change is proposed upstream. The workflow that produces these differences is in [FORK.md](FORK.md).

Keep this file current: a pull request into `next` that adds, changes or removes a divergence updates its entry here; when upstream merges one of our changes, its entry moves to "Merged upstream".

## Features

| What | Upstream by default | On `next` | Upstream status |
| --- | --- | --- | --- |
| **Realtime reconnects** | Queued events from a replaced WebSocket can reach the live client. | Queued callbacks only affect the current, active socket. | [#350](https://github.com/agentes-chat/agentes-chat/pull/350), open |
| **Backup time of day** | The `backup` service dumps the database at a fixed 03:00 UTC (22:00 in Cuba). | `BACKUP_AT` (`HH:MM`, UTC) sets the time; EducUp runs it at `08:00` UTC, early morning in Cuba. `BACKUP_INTERVAL_HOURS` counts from it. | [#2206](https://github.com/agentes-chat/agentes-chat/pull/2206), open |
| **Runner system certificates** | An empty certificate override can leave OpenSSL clients without a trust store. | Claude Code settings pin the system CA paths when the runner has supplied no override. | Adopted upstream PR [#2228](https://github.com/agentes-chat/agentes-chat/pull/2228) by its author before upstream merged it. Reconciles in the daily sync if merged. |
| **External agents** ([ADR 0281](docs/adr/0281-external-agents.md)) | Outside agents can use the chat over MCP only as a person or as an integration app; nobody can mention them and the chat never wakes them. | An agent whose brain lives outside (a ChatGPT dot, a Grok Bot, any MCP client) is a member people mention and DM. A mention wakes it through MCP Events (`agent.wake`, webhook mode, as ChatGPT expects) or an outgoing webhook with a sealed Bearer key. It reads and posts through `/mcp` as itself, with its own token or an OAuth connection made "as this agent". | [#2218](https://github.com/agentes-chat/agentes-chat/pull/2218) (issue [#2217](https://github.com/agentes-chat/agentes-chat/issues/2217)), open |
| **Task description line breaks** | The web task page and details dialog collapse single newlines in descriptions. | The description keeps the author's line breaks in both views. | Adopted upstream PR [#2076](https://github.com/agentes-chat/agentes-chat/pull/2076) by its author before upstream merged it. Reconciles in the daily sync if merged. |
| **Agent images** ([ADR 0282](docs/adr/0282-agent-images.md)) | An agent's look is only a drawn character (color, eyes, accessory). | Any agent, Lodi included, can also have an uploaded image (PNG, JPEG or WebP up to 2 MB, re-encoded by the server), shown on web, desktop and phone, with the drawing as fallback. `GET /api/instance` reports `api: 2`, so the phone app knows the server takes agent images. | [#2221](https://github.com/agentes-chat/agentes-chat/pull/2221) (issue [#2220](https://github.com/agentes-chat/agentes-chat/issues/2220)), open |
| **Workspace creation** | An invited member on a self-hosted server can make a workspace of their own. | `WORKSPACE_CREATION=owner` limits creation to the pinned installation owner and confirmed accounts approved through the optional operator API's early-access invitations. EducUp keeps the operator API disabled and uses the setting so people join workspaces by invitation. The setting defaults to `anyone`. | [#2244](https://github.com/agentes-chat/agentes-chat/pull/2244), draft |
| **Web draft attachments** | Switching conversations can drop the attachments from the composer. | Drafts share a tab limit of 20 files and 100 MiB uploading. Up to two preview decodes run at once, for images with a readable header up to 16 megapixels. Retained thumbnails are at most 128 pixels per side and 48 KiB. Removing a file or clearing drafts on sign-out or session expiry aborts its upload. The client tries to delete a newly created artifact if its late response arrives. A file can remain in Drive if the response is lost or deletion fails. Attachments from a failed voice recording can be restored only while its conversation stays mounted and the failed row is still present. During that time, restoration checks for room for every attachment before discarding the recording. | [#1856](https://github.com/agentes-chat/agentes-chat/pull/1856), open |
| **Web first-load budget** | The largest locale chunk may be 375 KiB gzip. | 377 KiB gzip. Russian includes the fork's external-agent and agent-image strings, the workspace creation warning, and upstream's support chat, reply errors and MCP approval wording. | Part of #2218, #2221 and [#2244](https://github.com/agentes-chat/agentes-chat/pull/2244) |

## Accepted, not built yet

| What | Summary |
| --- | --- |
| **Personal agents** ([ADR 0283](https://github.com/educup/agentes-chat/blob/feat/personal-agents/docs/adr/0283-personal-agents.md), branch `feat/personal-agents`) | Any member can make agents of their own, whatever their brain (an API key, their Claude Code or Codex, an external agent). Their handles live in the owner's own namespace, so each person's `@dot` is their own; only the owner wakes them; they read with the owner's access as configured (channels and DMs: only where called, all, or some); they show as "Dot (Ana's)". Includes templates and a manual option for external agents, more webhook authentication modes, and in-chat routine triggers. |

## Fork operations

| What | Upstream by default | On `next` |
| --- | --- | --- |
| **Default branch** | `main` | `next`; `main` mirrors upstream and nobody commits to it ([FORK.md](FORK.md)). |
| **Upstream sync** | None. | [`fork-sync.yml`](.github/workflows/fork-sync.yml) fast-forwards `main` daily and opens a pull request from `main` into `next`. |
| **Migration order** | `0412_approval_decided_via_app` follows `0411_agent_plugins`. | `0412_external_agents` was applied first. The approval SQL is identical and runs as `0413_approval_decided_via_app`. CI enforces the append-only history on `next` ([FORK.md](FORK.md#migration-order)). |
| **Images** | `ghcr.io/agentes-chat/agentes` and `…/backup`, published by upstream's CI from `main` and version tags. | [`fork-images.yml`](.github/workflows/fork-images.yml) builds both from pushes and manual runs on `next` as `ghcr.io/educup/agentes{,-backup}:sha-<commit>` and `:next`. The packages are private and the server pulls them with a read-only token. |
| **Deploy** | `deploy/deploy.sh` for upstream's Cloud. Self-hosters upgrade with `docker compose pull`. | [`fork-deploy.yml`](.github/workflows/fork-deploy.yml) calls [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh) over a forced SSH command. The server verifies `next` ancestry, reads the current and candidate app journals, pulls the app and backup images and validates the explicit Compose configuration, sets `SOURCE_URL` to the commit, and takes S3 and verified local backups. It closes ingress until the new app is healthy and the journal is verified, preserves the database on possible exposure, and resumes scheduled backup after ingress. Rollback checks the catalog when a migration may be partial, stages a full restore before any database swap and records an interruption checkpoint, and preserves failed-state dumps and recent migration boundaries. Restoring an older journal by hand requires `restore_from_dump`. The script applies ADR 0281's external-agent hold and grant changes against the database each version will use. See [FORK.md](FORK.md) for recovery and installation. |
| **Linux runner OOM policy** | systemd can stop the runner service when the kernel kills a child at its memory limit. | Runner services continue after a child OOM kill. The first start of an upgraded user runner adds the policy to the existing unit and reloads systemd. The root installer writes the updated system unit. | [#686](https://github.com/agentes-chat/agentes-chat/pull/686), open |
| **Database restore drill** | [SELF_HOSTING.md](SELF_HOSTING.md#backups-and-restore) documents a manual restore. | [`deploy/fork/restore-drill.sh`](deploy/fork/restore-drill.sh) restores an encrypted EducUp backup on an operator machine and checks its migration journal and key table counts. |
| **Workflows** | All of upstream's run. | Release, store, benchmark, catalog and CLA workflows are disabled because they need upstream's accounts. `CI` stays on for pull requests into `next` and ShellCheck includes the fork deploy. |
| **README** | Upstream's. | A note at the top pointing to [FORK.md](FORK.md). |

## EducUp's deployment

https://chat.educup.io runs `next` on an AWS Lightsail instance in `us-east-1`, with files in S3 (versioned, 30 days of old versions), daily `age`-encrypted dumps to S3 at 08:00 UTC, and its secrets in AWS Secrets Manager (the backup key never on the server). None of this changes code; it is configuration in `.env` on the server.

## Merged upstream

None yet.
