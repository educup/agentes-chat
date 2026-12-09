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
2. **Deploy**, by hand: run **Fork deploy** ([`fork-deploy.yml`](.github/workflows/fork-deploy.yml)) from Actions with a commit of `next` (empty: its head). It checks the commit is on `next` and its images exist, then reaches the server with a deploy key that may run only [`deploy/fork/agentes-deploy.sh`](deploy/fork/agentes-deploy.sh). That script takes a backup, points the server at the commit's images and `docker-compose.yml`, sets `SOURCE_URL` to the commit (the AGPL source link in the app), waits for `/api/health`, and rolls back to the previous files when the app doesn't answer. A rollback doesn't undo migrations: when one broke the schema, restore the backup taken just before (SELF_HOSTING.md, Backups and restore).
3. **Rolling back by hand**: run Fork deploy again with the earlier commit.

The server (Lightsail, `/opt/agentes`) keeps its secrets in `.env`; their source of truth is AWS Secrets Manager. When `deploy/fork/agentes-deploy.sh` changes, copy it to `/usr/local/bin/agentes-deploy` on the server.

## EducUp Chat app builds

The installers use the name **EducUp Chat**. Desktop uses `io.educup.chat.desktop`, and mobile uses `io.educup.chat` on Android and iOS. A fresh install connects to `https://chat.educup.io`; the server picker still accepts other servers. The apps keep the existing `agenteschat://` scheme for sign-in handoffs and pairing with compatible servers. If both forks are installed, the operating system chooses which app opens that scheme.

- **Desktop + Android**. Once the workflow is on the default branch, run [EducUp Chat installers](.github/workflows/fork-apps.yml) on `next` or a branch and choose the platforms. Windows x64 builds a per-user NSIS installer. macOS builds a universal DMG and ZIP. Linux x64 builds an AppImage and a Debian package. Select **Build Android APK and AAB** for both Android artifacts. For Android only, set Desktop to `none`. Every manual dispatch keeps outputs in that run's **Artifacts**. Android uses a fresh test certificate in manual builds. To move between test builds or switch to the release certificate, uninstall the test build first.
- **GitHub Release**. Push an `educup-v<major>.<minor>.<patch>` tag on a reviewed commit on `next` that includes [PR #41](https://github.com/educup/agentes-chat/pull/41). The [tag workflow](.github/workflows/fork-release-tag.yml) signals the [release workflow](.github/workflows/fork-app-release.yml) on the default branch. The release workflow verifies the pushed tag and commit ancestry before building from that SHA. It publishes the desktop installers and, when stable Android signing is configured, the APK and checksum to [EducUp's GitHub Releases](https://github.com/educup/agentes-chat/releases). A suffix such as `-rc.1` marks the release as a prerelease. The AAB stays in Actions. A rerun cannot replace an existing release. The tag labels the collection. The desktop version comes from `apps/desktop/src-tauri/tauri.conf.json` and the store versions come from `apps/mobile/versions.json`.
- **macOS opening**. The app has an ad-hoc signature and ships without Developer ID signing or notarization. Move it to Applications, then right-click **EducUp Chat** → **Open**. On macOS versions that require a separate approval, use **System Settings → Privacy & Security → Open Anyway** after the first attempt. After verifying the downloaded file's checksum, you can instead remove quarantine with `xattr -d com.apple.quarantine "/Applications/EducUp Chat.app"` and open it again.
- **Desktop updates**. Install newer packages from EducUp's GitHub Releases. The desktop app's Updates screen opens that page and the native updater is disabled.
- **iOS**. A manual run of [EducUp Chat iOS](.github/workflows/fork-ios.yml) builds an unsigned arm64 simulator ZIP. The verified tag runs the iOS build with credentials from the protected release environment. With all four Apple secrets it exports an IPA to Actions, or uploads to TestFlight if the environment variable `EDUCUP_UPLOAD_TESTFLIGHT=true`. Otherwise it builds the simulator ZIP.
- **Local Linux package**. With the [Linux prerequisites listed in the packaging workflow](.github/workflows/fork-apps.yml) and Bun dependencies installed, run `bash apps/desktop/scripts/build-educup.sh linux` from the repository root. It leaves the AppImage and Debian package under `apps/desktop/src-tauri/target/release/bundle`. The packaging script runs `apps/desktop/scripts/icons.ts`, which stages the artwork from `branding/desktop` once the visual rebrand lands. Until then the generator stages the existing icons.

### Release protections

Immutable releases are enabled. The default branch `next` requires pull requests with zero required approvals, by the owner's choice. The `release` GitHub environment requires approval from `leynier` and its deployment branch policy allows only the branch `next`. It has no allowed tag patterns. Store production signing and publishing credentials exclusively in `release`. The `app-test` environment carries no credentials.

Release operators must restrict creation of `educup-v*` tags and protect them against updates and deletion. Merge [PR #41](https://github.com/educup/agentes-chat/pull/41) before [PR #35](https://github.com/educup/agentes-chat/pull/35). Tag a commit reachable from `next` that includes #41 and still disables desktop reports and Bun crash uploads. The release workflow verifies the tagged source and the checksum for each installer before upload. Desktop packaging needs no signing secrets.

### Desktop runner migration

EducUp Chat keeps its runner homes under `~/.educup-chat-runner/orgs`. The upstream desktop and terminal tools keep their existing state under `~/.agentes-runner`. On devices with a previous EducUp test build, stop that build and pair the computer again from EducUp Chat for each workspace. The embedded server recreates its own homes automatically. After confirming the new connections, remove obsolete pairings from their workspace settings. The app leaves the older directory in place because it can still contain homes used by upstream.

For EAS builds, the profiles use EducUp's app ID and host. Set `EAS_PROJECT_ID` explicitly to an EducUp-owned Expo project if using EAS. The GitHub native builds work without an Expo project.

### Store and signing checklist

Add the following under **educup/agentes-chat → Settings → Environments → release → Environment secrets**.

- [ ] **Apple Developer**. Register the explicit IDs `io.educup.chat`, `io.educup.chat.share-extension`, `io.educup.chat.ExpoWidgetsTarget`, `io.educup.chat.watchkitapp` and `io.educup.chat.watchkitapp.widgets`. Register `group.io.educup.chat` and associate it with the iPhone app, share extension and iPhone widget. Enable Associated Domains, Push Notifications and Sign in with Apple on the iPhone app. The watch and its widget use the team-prefixed `io.educup.chat.watch` Keychain Access Group. Create the iOS app record for `io.educup.chat` in App Store Connect. Xcode manages the signing certificates and provisioning profiles through automatic signing.
- [ ] **App Store Connect API**. Create a team API key with the Admin role to let Xcode provision, sign and upload. Save the Developer team ID as `EDUCUP_APPLE_TEAM_ID`, the key ID as `EDUCUP_ASC_API_KEY_ID`, the issuer ID as `EDUCUP_ASC_API_ISSUER_ID`, and the full API key `.p8` text as `EDUCUP_ASC_API_KEY_P8`. The APNs key below is separate.
- [ ] **Android upload signing**. Create and back up an upload keystore for `io.educup.chat`. Save the base64-encoded file in `EDUCUP_ANDROID_KEYSTORE_BASE64` and set `EDUCUP_ANDROID_KEYSTORE_PASSWORD`, `EDUCUP_ANDROID_KEY_ALIAS` and `EDUCUP_ANDROID_KEY_PASSWORD`. The APK and AAB share this signature. Without the full set, Android setup is skipped and the release publishes desktop installers only. Manual builds use a temporary certificate and stay in Actions.
- [ ] **Google Play**. Create the app in Play Console, enroll in Play App Signing and upload the first signed AAB manually. Enable the Google Play Android Developer API and grant a dedicated service account permission to release to the internal track for this app. Save its full JSON key as `EDUCUP_PLAY_SERVICE_ACCOUNT_JSON`. Set the release environment variable `EDUCUP_UPLOAD_PLAY_INTERNAL=true` to upload subsequent tagged builds as internal drafts. Play upload runs separately from GitHub Release publication. Set the optional Actions variable `EDUCUP_ANDROID_VERSION_CODE_BASE` so `base + run number` exceeds any version code already uploaded. Installations using Play's app signing certificate and sideloads using a different certificate require a reinstall to switch channels.
- [ ] **App Links**. In the server's configuration set `APPLE_TEAM_ID` to EducUp's Developer team, `APPLE_APP_BUNDLE_ID=io.educup.chat`, `ANDROID_APP_PACKAGE=io.educup.chat` and `ANDROID_APP_CERT_SHA256` to the comma-separated SHA-256 fingerprints for Play's **app signing** certificate and the APK's certificate as applicable. Set these in the server deployment environment once the bundle and signing certificate exist. Verify `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` return HTTP 200 and the expected JSON after deployment. The server returns 404 for an association until its required values are configured. For Sign in with Apple on this server, configure the provider and its return URL as described in [`.env.example`](.env.example).

### Push notifications

The apps register native device tokens. The public agentes.chat relay holds the Firebase credentials and Apple signing-team credentials for the upstream apps. It cannot send to EducUp builds. For `chat.educup.io`, use direct delivery with the server's existing configuration ([FCM ADR](docs/adr/0152-android-push-straight-to-firebase.md), [APNs ADR](docs/adr/0178-iphone-push-straight-to-apple.md)).

- [ ] **FCM**. Create an EducUp Firebase project, enable the Cloud Messaging API and register Android package `io.educup.chat`. Put its base64-encoded `google-services.json` in the release environment secret `EDUCUP_GOOGLE_SERVICES_JSON_BASE64`. Rebuild the app after changing this file. Create a Firebase service account with permission to send FCM messages in that project and save its JSON key in the server's `FIREBASE_SERVICE_ACCOUNT`. This key differs from both the client JSON and the Play publishing key.
- [ ] **APNs**. In EducUp's Apple Developer account create an APNs token signing key authorized for `io.educup.chat` and the environments you use. Save the `.p8` contents (or their base64 encoding) in the server's `APNS_KEY`. Set `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_APP_IDS=io.educup.chat`. The provisioning profile determines the APNs environment; TestFlight uses production tokens.
- [ ] **Server**. Store the server credentials in the deployment's AWS Secrets Manager entry and provision them in the server's `.env`. Set `PUSH_SENDER=direct` and keep `PUSH_RELAY_SERVE=off` for this single server. If using a dedicated EducUp relay later, place the APNs/FCM credentials there with `PUSH_RELAY_SERVE=on` and set consuming servers' `PUSH_SENDER=relay` and `PUSH_RELAY_URL=https://<relay-host>/api/push-relay/v1`. Verify receipt on a physical Android and an iPhone running the EducUp build.

## Outbound traffic

The EducUp runtime disables usage reports, product analytics, automatic error reports, external problem-report uploads, upstream feedback and desktop update checks. Problem reports can still be copied locally. Feedback is available when the operator sets `FEEDBACK_EMAIL`. The fork serves its own fonts, scripts and preview image. Link previews are off by default. When enabled with `LINK_PREVIEWS=true`, the server fetches the posted address and serves validated thumbnails from its own origin. Setup uses the fork's Compose file and a locally built setup package. See [SELF_HOSTING.md](SELF_HOSTING.md#educup-fork) for settings that control functional outbound requests.

The default phone relay still delivers generic alerts to installed official apps. Those alerts open Activity on the named server. Direct FCM and APNs still support full notifications with credentials for the corresponding apps. Direct APNs is required for Live Activities on the fork.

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
