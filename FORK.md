# EducUp Chat fork

EducUp Chat is [EducUp](https://educup.io)'s public fork of [agentes-chat/agentes-chat](https://github.com/agentes-chat/agentes-chat). It runs EducUp's team chat and carries features we need before upstream has them. It is licensed under the same terms as upstream (AGPL-3.0, see [LICENSE](LICENSE)).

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

## Migration order

Treat the journal on `next` and the SQL of every migration in it as an append-only history. At integration time, assign fork migrations numbers after the highest migration on upstream `main` and after the last migration on `next`, in the order the fork PRs merge into `next`. Give each new entry a unique `idx` and tag and a `when` greater than the previous entry's. A generated migration on a feature branch is provisional. If another PR took its number, update the merge branch from `next` and renumber the pending SQL, journal entry and snapshot there before merging. Keep the branch proposed upstream based on upstream's history.

When upstream brings a migration whose number is taken or whose `when` precedes the tail of `next`, append it on the sync branch with a fresh number, index and later timestamp. Keep the SQL bytes so the Drizzle hash stays the same. Preserve the snapshots already on `next` and carry the new schema delta forward in a snapshot whose `prevId` points to the current tip. If upstream adopts a change already applied by the fork, keep the existing entry and reconcile the schema before adding any remaining SQL.

CI checks the journal and the SQL in its existing prefix against the PR's base on `next`. If `next` advances before merging, update the merge branch and check it again. For a local check, run `bun scripts/check-fork-migrations.ts origin/next` from the repository root after fetching.

## Images and deploy

`next` is what runs at https://chat.educup.io.

1. **Images.** Every push to `next` runs [`fork-images.yml`](.github/workflows/fork-images.yml). Manual builds also require the `next` branch. It publishes `ghcr.io/educup/agentes:sha-<commit>` and `ghcr.io/educup/agentes-backup:sha-<commit>` (plus `:next`, the moving head). The packages are private. The server pulls them with a read-only `read:packages` token, also kept in AWS Secrets Manager.
2. **Deploy.** Run **Fork deploy** ([`fork-deploy.yml`](.github/workflows/fork-deploy.yml)) with a commit of `next`, or leave the SHA empty to deploy its head when running from `next`. The workflow checks ancestry and both registry manifests before using the deploy key to run [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh). The server independently checks ancestry, pulls the candidate app and backup images, and reads the migration journals of the current and candidate app images. The backup image has no migrations. The script validates and runs the same explicit Compose project, files and env, checks disk space and takes an S3 backup. It then stops Caddy, the app and the scheduled backup and takes a local `pre.dump` from a private copy of the sealed database. Only Caddy and Tailscale can publish non-loopback ports. The script records the previous running app's image reference and ID and verifies its loopback binding before shutdown. Recovery uses that verified identity. It also checks the candidate's running reference, image ID and binding before opening ingress. Changes to the Postgres 18 service, volume, standard database settings or existing `agentes` project need a separate maintenance operation.
   - Caddy and Tailscale stay stopped through startup, the bounded loopback `/api/health` probe and journal verification. Both supported server roles run background jobs. Between candidate startup and successful validation or shutdown, a job can write to the database, perform an external action or delete a blob before removing the database row that references it. If a rewind is needed, `failed.dump` captures the database writes. A restored row can reference a missing blob and completed external actions still stand. If public exposure is observed or isolation cannot be verified, the checkpoint records it and recovery preserves the current database, even if the binding later disappears. Once the script attempts to open ingress, it keeps the healthy version and its database even if starting the proxy reports an error. The scheduled backup starts after ingress. If it fails to restart, the verified app stays online and the command reports a backup failure.
   - If startup fails, the script stops the app and checks the journal. An unchanged journal after a migration attempt also requires the same schema and index validity before it restarts the previous image. When the new version applied expected migrations, the script fully restores both archives into scratch databases to verify them, then swaps the staged pre-upgrade database into place with transactional renames. The outgoing database stays intact until the previous version is healthy. An unexpected journal or schema change, open database sessions or a restore failure stops automatic recovery and leaves the active database in place for inspection. The output names the active files, databases and recovery directory.
3. **Rolling back by hand.** Run Fork deploy with the earlier commit. If its image refuses the active journal, the deploy reports whether it found a compatible local dump. Check **restore_from_dump** to use that dump. The script requires the verification marker and measured database size (`pre.verified` and `pre.bytes`) before staging. It restores and verifies the dump in a scratch database while the current version is online. It then takes and verifies a fresh `pre.dump` of the current database, swaps in the checked copy and parks the original until the older app is healthy. Later writes remain in the fresh `pre.dump`. Blobs deleted since the chosen snapshot need separate recovery, as described below. If the older app fails while isolation is confirmed, the script rechecks disk space and archives its failed state before putting the parked database back.

Local recovery archives and previous Compose files live under `/opt/agentes/.deploys/<stamp>/`, readable only by root. The script keeps the newest verified `pre.dump` for each of the five most recently backed up distinct journals. It also keeps directories with `failed.dump`, unresolved attempts and legacy archives. For a legacy dump without verified size, first restore it on an operator machine with PostgreSQL 18 and pgvector using `pg_restore --exit-on-error --single-transaction`. Compare its actual journal with `pre.journal` and the target image, and measure it with `pg_database_size`. Use the [manual recovery procedure](SELF_HOSTING.md#backups-and-restore) with that measured capacity. Archives past their recovery window can be removed manually.

For blobs in S3, list versions of the exact object key with `aws s3api list-object-versions`. Identify the data version immediately before the deletion or the version corresponding to the database snapshot, fetch it by version ID and verify it. Copy the verified version to the same key so it becomes current. EducUp retains noncurrent versions for 30 days. If a version has expired, recovery needs a separate copy of the object. For blobs on the local `files` volume, restore the matching file from a volume or filesystem backup. [Restoring previous object versions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/RestoringPreviousVersions.html).

Before a version without external agents (ADR 0281) serves traffic, the script holds them, always after any restore, so the hold matches the database that version gets: a no-op on a database from before external agents, a hold on one from after. A healthy version with external agents lifts only those holds, after a deploy or a rollback.

**Interrupted deploy.** The root-owned `.deploys/state.json` records the phase, archive, Compose project, previous running image identity, database OIDs and any observed or unverified public exposure. When the script can handle the interruption before public startup, it attempts to reopen the database and restart the previous stack where the journal and catalog allow it. A later run refuses to proceed while the checkpoint remains. Inspect the named archive, list `pg_database` from the maintenance database `postgres`, and compare the OIDs and connection flags with the checkpoint. If it says `preparing`, confirm the original stack is running and inspect any scratch restore. For `quiescing`, `cutover` or `installing`, identify which database is live or parked and recover the previous files with ingress closed. For `testing`, `rollback` or `recovering`, keep ingress closed and check the journal and archives before choosing a database or restarting an app. For `publishing` or `reopening_previous`, clients may already have written. Check that version's app and ingress and preserve its database. When `exposure_possible` is true, preserve the current database. Keep a copy of the checkpoint and clear the live state file only after confirming that the intended app, files and database are back in service.

**Install after merge.** The Lightsail server keeps secrets in `/opt/agentes/.env` with AWS Secrets Manager as their source of truth. Verify `jq`, `curl`, `flock` and Docker Compose are available, and that `BIND_ADDRESS` is unset or `127.0.0.1`. The project directory, its ancestors, `.env`, Compose files, recovery archives and the lock path must be root-owned, free of symlinks and protected from group and world writes. The deploy requires `.env` to have mode `0600` and preserves that mode when replacing it. As root, stage the verified script in a root-owned private directory on the same filesystem as `/usr/local/bin` and save the currently installed copy. Run `install -o root -g root -m 0755` to create the staged executable, check it with `sh -n` and match its checksum to the merged copy. Use `mv -fT` to atomically rename it over `/usr/local/bin/agentes-deploy` and verify the installed checksum. The existing forced command passes one argument, either `<sha>` or `<sha> --restore-from-dump`. Installation does not trigger a deploy.

## Outbound traffic

The EducUp runtime disables usage reports, product analytics, automatic error reports, external problem-report uploads, upstream feedback and desktop update checks. A configured desktop release token reads downloads from the EducUp repository by default. Problem reports can still be copied locally. Feedback is available when the operator sets `FEEDBACK_EMAIL`. The fork serves its own fonts, scripts and preview image. Link previews are off by default. When enabled with `LINK_PREVIEWS=true`, the server fetches the posted address and serves validated thumbnails from its own origin. The workspace-scoped cache rechecks conversation access on every HTTP request, and thumbnail reads and decoding share a bounded process-wide queue. Clients retry up to twice while showing a card with a pending thumbnail. The optional Compose Tailscale service disables client log uploads. Setup uses the fork's Compose file and a locally built setup package. See [SELF_HOSTING.md](SELF_HOSTING.md#educup-fork) for settings that control functional outbound requests.

EducUp runs without the upstream push relay. `PUSH_SENDER=auto` uses direct FCM or APNs for each platform with configured credentials. Platforms without credentials receive no phone push. Web and desktop notifications use their own paths. Other operators can explicitly select `PUSH_SENDER=relay` for generic alerts. Direct APNs is required for Live Activities.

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

The `main` mirror carries upstream's image publishing configuration verbatim. A denied push to `ghcr.io/agentes-chat/*` from that branch is expected and harmless to EducUp. On `next`, publishing to upstream namespaces is gated to the upstream repository. The Fork images workflow publishes to EducUp's registry.

## EducUp Chat branding

The fork's display name, blue, web address, support link and source URL are configured in [brand.json](packages/i18n/src/brand.json). [brand.ts](packages/i18n/src/brand.ts) applies the display name to existing UI translations before interpolation, so locale files can follow upstream. Web clients load the Vilin SVG as an asset. The server embeds the vector where it must render a standalone error page.

[Vilin's source SVG](branding/vilin.svg) comes from EducUp's promo project (`educup-promo-video-v2/public/brand/sloth.svg`). After editing the source or the brand config, run `uv run --with cairosvg --with pillow python branding/generate.py` and `bun run sync:unavailable` from the root. Commit the generated assets with the source. The existing desktop builds run `bun apps/desktop/scripts/icons.ts` and Tauri's icon generator to produce the platform bundle icons. Run `docs/design/desktop/render.sh` for the runner’s desktop wallpaper and menu icon. Custom workspace logos and user-selected agent icons still use the corresponding workspace art.

About and legal credit agentes.chat and retain the upstream notices. The source offer in web About, sign-in, guest views, downloads, authorization, the legal fallback and the API reference uses `SOURCE_URL`. The fork deploy sets it to the deployed server commit. The desktop About link uses the desktop build’s checkout revision when Git metadata is available.

The locale audit freezes existing upstream display literals in `packages/i18n/test/legacy-brand-templates.json` to avoid rewriting upstream locale files. Use `{{brandName}}` in new or edited product copy. The audit reads raw templates before branding and permits upstream Cloud references only at the keys listed in `packages/i18n/test/brand-words.ts`.

## Shipped languages

EducUp Chat offers Spanish and English. Spanish is the default when there is no language information. Explicit Spanish tags resolve to Spanish. Explicit English, retired, and other unsupported tags resolve to English. Language negotiation chooses the highest-priority shipped language and uses English when all explicit tags are unsupported. English is also the source and per-key fallback. The test preload in [bunfig.toml](bunfig.toml) keeps the upstream locale suite and its exact-text assertions working. Run tests from the repository root to load it automatically. From an app or package directory, use `bun test --preload ../../packages/i18n/test/preload.ts <test-file>`.

To re-enable a locale, add its code to [shipped-locales.json](packages/i18n/src/shipped-locales.json) and move its catalog entries from the test registrations into the corresponding runtime catalogs for shared strings, help, legal, email, push, phone and desktop. Update the static web boot and unavailable pages, run `bun run sync:unavailable`, and add the desktop native metadata and installer language where supported. Expo and the Watch plugin read the allowlist directly. Add native strings for the locale in the iPhone locale assets and the Watch app and complications catalogs under `apps/mobile/watch`. Run the locale and native config tests and check the web build and bundle budget before opening the PR.
