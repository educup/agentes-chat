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

1. **Images**: every push to `next` runs [`fork-images.yml`](.github/workflows/fork-images.yml), which builds the app and backup images from that commit and publishes `ghcr.io/educup/agentes:sha-<commit>` and `ghcr.io/educup/agentes-backup:sha-<commit>` (plus `:next`, the moving head). The packages are private (the `educup` organization allows no public packages); the server pulls them with a read-only `read:packages` token, also kept in AWS Secrets Manager.
2. **Deploy**, by hand: run **Fork deploy** ([`fork-deploy.yml`](.github/workflows/fork-deploy.yml)) from Actions with a commit of `next` (empty: its head). It checks the commit is on `next` and its images exist, then reaches the server with a deploy key that may run only [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh). That script takes a backup, points the server at the commit's images and `docker-compose.yml`, sets `SOURCE_URL` to the commit (the AGPL source link in the app), waits for `/api/health`, and rolls back to the previous files when the app doesn't answer. A rollback doesn't undo migrations: when one broke the schema, restore the backup taken just before (SELF_HOSTING.md, Backups and restore).
3. **Rolling back by hand**: run Fork deploy again with the earlier commit.

The server (Lightsail, `/opt/agentes`) keeps its secrets in `.env`; their source of truth is AWS Secrets Manager. When `deploy/fork/agentes-deploy.sh` changes, copy it to `/usr/local/bin/agentes-deploy` on the server.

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

## EducUp Chat branding

The fork's display name, blue, web address, support link and source URL are configured in [brand.json](packages/i18n/src/brand.json). [brand.ts](packages/i18n/src/brand.ts) applies the display name to existing UI translations before interpolation, so locale files can follow upstream. Web clients load the Vilin SVG as an asset. The server embeds the vector where it must render a standalone error page.

[Vilin's source SVG](branding/vilin.svg) comes from EducUp's promo project (`educup-promo-video-v2/public/brand/sloth.svg`). After editing the source or the brand config, run `uv run --with cairosvg --with pillow python branding/generate.py` and `bun run sync:unavailable` from the root. Commit the generated assets with the source. The existing desktop builds run `bun apps/desktop/scripts/icons.ts` and Tauri's icon generator to produce the platform bundle icons. Run `docs/design/desktop/render.sh` for the runner’s desktop wallpaper and menu icon. Custom workspace logos and user-selected agent icons still use the corresponding workspace art.

About and legal credit agentes.chat and retain the upstream notices. The source offer in web About, sign-in, guest views, downloads, authorization, the legal fallback and the API reference uses `SOURCE_URL`. The fork deploy sets it to the deployed server commit. The desktop About link uses the desktop build’s checkout revision when Git metadata is available.

The locale audit freezes existing upstream display literals in `packages/i18n/test/legacy-brand-templates.json` to avoid rewriting upstream locale files. Use `{{brandName}}` in new or edited product copy. The audit reads raw templates before branding and permits upstream Cloud references only at the keys listed in `packages/i18n/test/brand-words.ts`.
