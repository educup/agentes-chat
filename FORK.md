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

1. **Images.** Every push to `next` runs [`fork-images.yml`](.github/workflows/fork-images.yml). Manual builds also require the `next` branch. It publishes `ghcr.io/educup/agentes:sha-<commit>` and `ghcr.io/educup/agentes-backup:sha-<commit>` (plus `:next`, the moving head). The packages are private. The server pulls them with a read-only `read:packages` token, also kept in AWS Secrets Manager.
2. **Deploy.** Run **Fork deploy** ([`fork-deploy.yml`](.github/workflows/fork-deploy.yml)) with a commit of `next`, or leave the SHA empty to deploy its head when running from `next`. The workflow checks the commit and images before using the deploy key to run [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh). The server independently checks ancestry through the public GitHub API before pulling anything. It validates both images' migration journals and the staged Compose configuration, checks disk space and takes an S3 backup. It then stops Caddy, the app and the scheduled backup and takes a local `pre.dump` from a private copy of the sealed database. The app port must publish only on IPv4 loopback. The deploy uses the existing Postgres 18 service and its standard database settings. Changes to that service, volume or Compose project need a separate maintenance operation.
   - Caddy stays stopped through startup, the bounded loopback `/api/health` probe and journal verification. This also applies to the Tailscale proxy if enabled. Background workers can write to the database or perform external actions before HTTP starts. If a rewind is needed, their database writes are captured in `failed.dump` for manual recovery. The database restore cannot undo their external actions. Once the script attempts to open ingress, it keeps the healthy version and its database even if starting the proxy reports an error.
   - If startup fails, the script stops the app and checks the journal. An unchanged journal after a migration attempt also requires the same schema and index validity before it restarts the previous image. When the new version applied expected migrations, the script fully restores both archives into scratch databases to verify them, then swaps the staged pre-upgrade database into place with transactional renames. The outgoing database stays intact until the previous version is healthy. An unexpected journal or schema change, open database sessions or a restore failure stops automatic recovery and leaves the active database in place for inspection. The output names the active files, databases and recovery directory.
3. **Rolling back by hand.** Run Fork deploy with the earlier commit. If its image refuses the active journal, the deploy reports whether it found a compatible local dump. Check **restore_from_dump** to use that dump. The script first restores and verifies it in a scratch database while the current version is online. It then takes and verifies a fresh `pre.dump` of the current database, swaps in the checked copy and parks the original until the older app is healthy. Writes since the selected dump leave the live database and remain in the fresh `pre.dump`. If the older app fails, the script archives its failed state before putting the parked database back.

Local recovery archives and previous Compose files live under `/opt/agentes/.deploys/<stamp>/`, readable only by root. The script keeps the newest verified `pre.dump` for each of the five most recently backed up distinct journals. It also keeps directories with `failed.dump`, unresolved attempts and legacy archives awaiting verification. Review and remove those archives manually once their recovery window has passed. For releases without a compatible local dump, see [SELF_HOSTING.md](SELF_HOSTING.md) under Backups and restore.

Before a version without external agents (ADR 0281) serves traffic, the script holds them, always after any restore, so the hold matches the database that version gets: a no-op on a database from before external agents, a hold on one from after. A healthy version with external agents lifts only those holds, after a deploy or a rollback.

The server (Lightsail, `/opt/agentes`) keeps its secrets in `.env`. Their source of truth is AWS Secrets Manager. After merging a deploy-script change, verify the server has `jq`, `curl`, `flock` and Docker Compose, and that `BIND_ADDRESS` is unset or `127.0.0.1`. Copy the script from the merged commit to the server and run `sh -n` on it. As root, save the current `/usr/local/bin/agentes-deploy` and install the new script as `root:root` with mode `0755`. Verify the installed file's checksum against the merged copy. The existing forced command passes one argument, either `<sha>` or `<sha> --restore-from-dump`. Installing the script does not run a deploy.

## Database restore drill

Run [`deploy/fork/restore-drill.sh`](deploy/fork/restore-drill.sh) weekly from a trusted Linux operator machine with local Docker, Bash, Git, GNU coreutils, OpenSSL, `age`, `jq`, AWS CLI v2, and `gh` signed in for Actions logs. The AWS `educup` profile needs read access to the encrypted backup bucket and the backup identity in Secrets Manager. Refresh the local fork refs so Git has the deployed commit.

```sh
git fetch origin next
systemd-run --user --scope -p MemoryMax=6G -- flock /tmp/agentes-heavy.lock deploy/fork/restore-drill.sh
```

The drill selects the newest encrypted dump by its UTC filename and reads the deployed image SHA from the latest successful Fork deploy log. If the most recent deploy is incomplete, or its log is unavailable, verify the running image SHA from the deployment records and pass `--sha FULL_COMMIT_SHA`. Use `--dump agentes-YYYYMMDD-HHMMSS.dump.age` to replay a specific backup. The drill compares each restored migration's timestamp and SQL hash against the exact source commit copied into that app image.

The report includes backup age, the migration result, pgvector, and counts for users, organizations, channels, messages and agents. Each of those tables must contain rows. A backup older than 26 hours produces a warning even if the restore passes. Check the backup schedule and upload logs if that happens. A nonzero exit means the drill could not establish recoverability for the selected dump and image. Check the failed phase. A pre-deploy backup can have the previous image's journal. Re-run with the SHA that was live when the dump was taken to verify that recovery point. Check the next scheduled dump against the new image.

The age identity and dump files are private to the operator and removed on exit, along with the disposable Postgres container and its volume. The database port is bound to loopback only. This drill covers the PostgreSQL dump. The separate recovery steps for uploaded files and `AGENTES_SECRET` are in [SELF_HOSTING.md](SELF_HOSTING.md#backups-and-restore). Run the drill on the operator machine so the age private key stays outside the production server and GitHub Actions.

## Workflows in this fork

Upstream's release, store, benchmark and CLA workflows are disabled here; they need upstream's secrets and accounts. `CI` stays on, so pull requests into `next` (the daily sync included) are checked.
