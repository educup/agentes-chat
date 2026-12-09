# EducUp's fork of agentes.chat

This is [EducUp](https://educup.io)'s public fork of [agentes-chat/agentes-chat](https://github.com/agentes-chat/agentes-chat). It runs EducUp's team chat and carries features we need before upstream has them. It is licensed under the same terms as upstream (AGPL-3.0, see [LICENSE](LICENSE)).

## Branches

| Branch | What it is |
| --- | --- |
| `main` | An exact copy of upstream's `main`. Nobody commits to it; the daily sync moves it. |
| `next` | The default branch: upstream plus our features. What we build and deploy. |
| `<feature>` | One branch per feature, always started from `main`. |

## Daily sync

[`.github/workflows/fork-sync.yml`](.github/workflows/fork-sync.yml) runs every day at 09:00 UTC:

1. It fast-forwards `main` to upstream's `main`.
2. When `next` is behind `main`, it opens a pull request from `main` into `next` (or leaves the one already open, which picks up the new commits).

Merge that pull request with a **merge commit**, never squash or rebase, so `main`'s history stays in `next`. Resolve conflicts as they come, on a branch from `next`, keeping both our features and upstream's changes. A new workflow file from upstream is enabled here by default: check it in the pull request and disable it in Actions when it doesn't belong in the fork.

## Adding a feature

Every change we want is offered upstream first, and reaches `next` at the same time:

1. **Branch from `main`**: `git fetch origin && git switch -c <feature> origin/main`. Starting from `main` keeps the branch free of fork-only commits, so upstream can merge it as is.
2. **Propose it upstream**: push the branch to this fork and open a pull request into `agentes-chat/agentes-chat:main`. Follow upstream's [CONTRIBUTING.md](CONTRIBUTING.md) and accept its [CLA](CLA.md) when the bot asks.
3. **Merge it into `next` too**: open a pull request from `<feature>` into `next` here and merge it with a merge commit. **Keep the upstream pull request open**; don't delete the branch while it is.
4. **Follow up upstream**: push review fixes to the same branch, then merge `<feature>` into `next` again.
   - If upstream **merges** it, the change comes back to `next` through the daily sync pull request. Git sees the same change on both sides; a conflict, if any, is resolved in that pull request.
   - If upstream **declines** it, it stays only in `next`. Note why in the feature's pull request into `next`.

Fork-only changes that upstream would never take (this file, the sync workflow, EducUp's deployment settings) go straight to `next` through a pull request, never to `main`.

[DIVERGENCE.md](DIVERGENCE.md) lists every way `next` differs from upstream, with what upstream does by default and why we changed it. A pull request into `next` that adds, changes or removes a divergence updates it.

## Images and deploy

`next` is what runs at https://chat.educup.io.

1. **Images**: every push to `next` runs [`fork-images.yml`](.github/workflows/fork-images.yml), which builds the app and backup images from that commit and publishes `ghcr.io/educup/agentes:sha-<commit>` and `ghcr.io/educup/agentes-backup:sha-<commit>` (plus `:next`, the moving head). The packages are private (the `educup` organization allows no public packages); the server pulls them with a read-only `read:packages` token, also kept in AWS Secrets Manager.
2. **Deploy**, by hand: run **Fork deploy** ([`fork-deploy.yml`](.github/workflows/fork-deploy.yml)) from Actions with a commit of `next` (empty: its head). It checks the commit is on `next` and its images exist, then reaches the server with a deploy key that may run only [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh). That script compares the database's migrations with the ones the commit's image knows, takes a backup to S3 and a local dump (`/opt/agentes/.deploys/<stamp>/pre.dump`, readable by root alone; with the app stopped for it when the new version will migrate, so a restore loses nothing written afterwards), points the server at the commit's images and `docker-compose.yml`, sets `SOURCE_URL` to the commit (the AGPL source link in the app) and waits for `/api/health`.
   - **When the app doesn't answer**, it stops it and rolls back. If the database's migrations are unchanged, it puts back the previous files. If the new version applied migrations (the previous image's guard refuses a database with migrations it doesn't know), it dumps the failed state (`failed.dump`), restores `pre.dump` into an emptied database, checks its migrations are the ones it had, and only then starts the previous version. When anything doesn't add up (migrations the new image doesn't know, another client connected to the database, a dump or restore that fails), it stops with the app down and says why and which files to use, rather than guess.
3. **Rolling back by hand**: run Fork deploy again with the earlier commit. When that commit's image knows fewer migrations than the database has, the deploy refuses before changing anything and says whether a local dump would do. Check **restore_from_dump** to go back anyway: it dumps the current database, restores the newest local pre-upgrade dump that commit accepts (everything written since that dump is lost; it stays in the new `pre.dump`) and deploys the commit on it. The dumps of the last five deploys are kept; past those, restore a backup by hand (SELF_HOSTING.md, Backups and restore).

Before a version without external agents (ADR 0281) serves traffic, the script holds them, always after any restore, so the hold matches the database that version gets: a no-op on a database from before external agents, a hold on one from after. A healthy version with external agents lifts only those holds, after a deploy or a rollback.

The server (Lightsail, `/opt/agentes`) keeps its secrets in `.env`; their source of truth is AWS Secrets Manager. When `deploy/fork/agentes-deploy.sh` changes, copy it to `/usr/local/bin/agentes-deploy` on the server (root, 0755). The deploy key's forced command passes the request as one argument (`<sha>` or `<sha> --restore-from-dump`); the script accepts nothing else.

## Workflows in this fork

Upstream's release, store, benchmark and CLA workflows are disabled here; they need upstream's secrets and accounts. `CI` stays on, so pull requests into `next` (the daily sync included) are checked.
