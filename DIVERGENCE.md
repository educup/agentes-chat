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
| **Web first-load budget** | The largest locale chunk may be 375 KiB gzip. | 377 KiB: Russian includes the fork's external-agent and agent-image strings alongside upstream's support chat, reply errors and MCP approval wording. | Part of #2218 and #2221 |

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
| **Linux runner OOM policy** | systemd can stop the runner service when the kernel kills a child at its memory limit. | Runner services continue after a child OOM kill. The first start of an upgraded user runner adds the policy to the existing unit and reloads systemd. The root installer writes the updated system unit. | [#686](https://github.com/agentes-chat/agentes-chat/pull/686), open |
| **Database restore drill** | [SELF_HOSTING.md](SELF_HOSTING.md#backups-and-restore) documents a manual restore. | [`deploy/fork/restore-drill.sh`](deploy/fork/restore-drill.sh) restores an encrypted EducUp backup on an operator machine and checks its migration journal and key table counts. |
| **Workflows** | All of upstream's run. | Release, store, benchmark, catalog and CLA workflows are disabled (they need upstream's accounts); `CI` stays on for pull requests into `next`. Its upstream image jobs require the upstream repository. The exact `main` mirror can report a denied upstream registry push without affecting EducUp images. |
| **Telemetry and reports** | Daily usage reporting in production, opt-in analytics/Sentry, user-submitted diagnostics and feedback to upstream by default. | The fork's app and worker ignore collector settings and disable reporting. Diagnostic previews can be copied. Feedback goes to the operator's configured email, and old jobs targeting the upstream inbox cannot send. |
| **Bun crash reports** | The bundled runtime can send native crash diagnostics to `bun.report` or a configured override. | The desktop, managed runner launches and app container disable crash reporting and clear the endpoint override before starting Bun. |
| **Install and apps** | Setup can download the upstream Compose file and npm package. The desktop polls the upstream release feed. The phone defaults to the upstream server and EAS project and can resume saved Expo push registration. | Setup uses local fork files, the onboarding installer is served by EducUp and upgrade commands select EducUp Compose and images. Desktop release checks are disabled. When a release token is configured, the download API defaults to EducUp's repository. Self-hosted administrators can copy the Compose upgrade command from About without release lookup. Every phone profile defaults to EducUp. EAS needs an explicit project, Expo/EAS workflows, scripts and profiles disable CLI analytics, and the fork disables Expo token upload while keeping APNs/FCM. |
| **Phone relay** | Auto selects the relay where the server lacks direct credentials, passing text, routing IDs and Live Activity state. | `auto` uses direct credentials per platform and sends nothing when they are absent. EducUp leaves the relay off. Explicit `relay` uses generic text, device routing and the server address. Web and desktop use separate paths. |
| **Web destinations** | Automatic site-icon lookups and public search fallbacks for the search tools. | Cached site icons still render. Search and image search require Brave or SearXNG configuration. Explicit page fetches remain available. Link previews are opt-in through `LINK_PREVIEWS=true`. The server rechecks access and workspace standing, isolates cached work by workspace, and serves size-limited thumbnails from the same origin. Downloads and decoding share a bounded process-wide queue. Cards stay visible and clients retry up to twice when that queue is busy. |
| **Tailscale logs** | Tailscale clients ship operational logs when the optional service is used. | The Compose profile sets `TS_NO_LOGS_NO_SUPPORT=true`. Coordination and connectivity for the tailnet remain available. |
| **README** | Upstream's. | A note at the top pointing to [FORK.md](FORK.md). |

## EducUp's deployment

https://chat.educup.io runs `next` on an AWS Lightsail instance in `us-east-1`, with files in S3 (versioned, 30 days of old versions), daily `age`-encrypted dumps to S3 at 08:00 UTC, and its secrets in AWS Secrets Manager (the backup key never on the server). None of this changes code; it is configuration in `.env` on the server.

## Merged upstream

None yet.
