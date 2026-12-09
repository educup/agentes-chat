# How `next` differs from upstream

What EducUp's `next` changes compared with [agentes-chat/agentes-chat](https://github.com/agentes-chat/agentes-chat) `main`, and why. Each entry says what upstream does by default, what we changed, and where the change is proposed upstream. The workflow that produces these differences is in [FORK.md](FORK.md).

Keep this file current: a pull request into `next` that adds, changes or removes a divergence updates its entry here; when upstream merges one of our changes, its entry moves to "Merged upstream".

## Features

| What | Upstream by default | On `next` | Upstream status |
| --- | --- | --- | --- |
| **Backup time of day** | The `backup` service dumps the database at a fixed 03:00 UTC (22:00 in Cuba). | `BACKUP_AT` (`HH:MM`, UTC) sets the time; EducUp runs it at `08:00` UTC, early morning in Cuba. `BACKUP_INTERVAL_HOURS` counts from it. | [#2206](https://github.com/agentes-chat/agentes-chat/pull/2206), open |
| **External agents** ([ADR 0281](docs/adr/0281-external-agents.md)) | Outside agents can use the chat over MCP only as a person or as an integration app; nobody can mention them and the chat never wakes them. | An agent whose brain lives outside (a ChatGPT dot, a Grok Bot, any MCP client) is a member people mention and DM. A mention wakes it through MCP Events (`agent.wake`, webhook mode, as ChatGPT expects) or an outgoing webhook with a sealed Bearer key. It reads and posts through `/mcp` as itself, with its own token or an OAuth connection made "as this agent". | [#2218](https://github.com/agentes-chat/agentes-chat/pull/2218) (issue [#2217](https://github.com/agentes-chat/agentes-chat/issues/2217)), open |
| **Agent images** ([ADR 0282](docs/adr/0282-agent-images.md)) | An agent's look is only a drawn character (color, eyes, accessory). | Any agent, Lodi included, can also have an uploaded image (PNG, JPEG or WebP up to 2 MB, re-encoded by the server), shown on web, desktop and phone, with the drawing as fallback. `GET /api/instance` reports `api: 2`, so the phone app knows the server takes agent images. | [#2221](https://github.com/agentes-chat/agentes-chat/pull/2221) (issue [#2220](https://github.com/agentes-chat/agentes-chat/issues/2220)), open |
| **Images on endpoint models** | Other provider models usually get text only. | An admin can enable pictures per model on either endpoint API, with defaults from the model list where available. Turning pictures off blocks them on both APIs. | Adopted upstream PR [#2079](https://github.com/agentes-chat/agentes-chat/pull/2079) before upstream merged it. |
| **Endpoint context windows** | Other provider models use a 200k context window. | Each model uses its configured or listed window, then the catalog window inferred from its name, then 200k. Output uses at most a quarter of that window. | Adopted upstream PR [#1897](https://github.com/agentes-chat/agentes-chat/pull/1897) before upstream merged it. |
| **System tasks on endpoint models** | An endpoint-only workspace skips routing and background AI tasks. | An admin explicitly enables a saved endpoint configuration for workspace background tasks. Configuration changes clear permission and probes. Its first passing model can route and run those tasks, with direct conversations excluded from summaries, titles and reflection. The newest channel history fits the selected model's window. AI status guides admins when tasks are paused. Calls share a deadline across discovery and inference and back off after repeated failures. | [#2245](https://github.com/agentes-chat/agentes-chat/pull/2245) (issue [#1766](https://github.com/agentes-chat/agentes-chat/issues/1766)), open |
| **Web first-load budget** | The largest locale chunk may be 375 KiB gzip. | 377 KiB: Russian includes the fork’s external-agent, agent-image, endpoint context-window and system-task strings alongside upstream’s support chat, reply errors and MCP approval wording. | Part of #2218, #2221, #1897 and #2245 |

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
| **Images** | `ghcr.io/agentes-chat/agentes` and `…/backup`, published by upstream's CI from `main` and version tags. | [`fork-images.yml`](.github/workflows/fork-images.yml) builds both from every push to `next` as `ghcr.io/educup/agentes{,-backup}:sha-<commit>` and `:next`. The packages are private (the `educup` organization allows no public packages); the server pulls them with a read-only token. |
| **Deploy** | `deploy/deploy.sh` for upstream's Cloud; self-hosters upgrade with `docker compose pull`. | [`fork-deploy.yml`](.github/workflows/fork-deploy.yml), by hand, runs [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh) on the server through a deploy key that may run nothing else: backup, switch images and compose file, set `SOURCE_URL` to the commit (the AGPL source link), wait for `/api/health`, roll back when it doesn't answer. Before a version without external agents serves traffic, it holds them and marks their OAuth grants (ADR 0281's rollback steps), and reverses that on the way back. |
| **Workflows** | All of upstream's run. | Release, store, benchmark, catalog and CLA workflows are disabled (they need upstream's accounts); `CI` stays on for pull requests into `next`. |
| **README** | Upstream's. | A note at the top pointing to [FORK.md](FORK.md). |

## EducUp's deployment

https://chat.educup.io runs `next` on an AWS Lightsail instance in `us-east-1`, with files in S3 (versioned, 30 days of old versions), daily `age`-encrypted dumps to S3 at 08:00 UTC, and its secrets in AWS Secrets Manager (the backup key never on the server). None of this changes code; it is configuration in `.env` on the server.

## Merged upstream

None yet.
