#!/bin/sh
# EducUp's deploy of one commit of next (FORK.md, .github/workflows/fork-deploy.yml), on the server in
# /opt/agentes. Installed as /usr/local/bin/agentes-deploy (root, 0755) and reached only through the deploy
# key's forced command in ~ubuntu/.ssh/authorized_keys:
#   command="sudo /usr/local/bin/agentes-deploy \"$SSH_ORIGINAL_COMMAND\"",restrict ssh-ed25519 AAAA… fork-deploy
# The forced command passes the whole request as one argument: "<sha>" or "<sha> --restore-from-dump".
#
# For that commit it: compares the database's migrations (drizzle.__drizzle_migrations) with the ones the commit's
# image knows, takes a backup to S3 and a local dump (.deploys/<stamp>/pre.dump, with the app stopped when the new
# version will migrate, so nothing written afterwards is lost by a restore), points .env at its images
# (ghcr.io/educup/agentes{,-backup}:sha-<commit>) and SOURCE_URL at its source, swaps in its docker-compose.yml,
# brings the services up (migrations run on boot) and waits for /api/health.
#
# When the app doesn't answer, it stops it and rolls back. If the database's migrations are as they were, it puts
# back the previous .env and compose files. If the new version applied migrations (the previous image would refuse
# that database), it first dumps the failed state (failed.dump), restores pre.dump into an emptied database and
# checks it has the migrations it had before. Anything else (migrations the new image doesn't know, another client
# connected to the database, a missing dump) stops it with the app down and a message, rather than guess.
#
# A commit whose image knows fewer migrations than the database has (going back by hand past a migration) is
# refused before anything changes, unless --restore-from-dump asks to restore the newest local dump that image
# accepts; that dump replaces the database, after a dump of the current one (pre.dump) in case it must come back.
#
# A version without external agents (ADR 0281) never runs them: they are put on hold before it starts, after any
# restore, so the hold matches the database that version gets (a no-op on one from before external agents). The
# last ten deploys' files stay in .deploys/, and the dumps of the last five.
set -eu

usage() {
  echo "usage: agentes-deploy <full commit SHA of next> [--restore-from-dump]" >&2
  exit 2
}
[ $# -ge 1 ] && [ $# -le 2 ] || usage
request="$*"
sha=${request%% *}
case ${request#"$sha"} in
  "") restore=0 ;;
  " --restore-from-dump") restore=1 ;;
  *) usage ;;
esac
case $sha in
  *[!0-9a-f]* | "") usage ;;
esac
if [ ${#sha} -ne 40 ]; then
  echo "agentes-deploy: a full 40-character commit SHA, got ${#sha} characters" >&2
  exit 2
fi

dir=${AGENTES_DIR:-/opt/agentes}
cd "$dir"
exec 9>"${AGENTES_LOCK:-/run/agentes-deploy.lock}"
flock -n 9 || {
  echo "agentes-deploy: another deploy is running" >&2
  exit 1
}

keep_deploys=10
keep_dumps=5
app=ghcr.io/educup/agentes:sha-$sha
backup=ghcr.io/educup/agentes-backup:sha-$sha
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

say() { echo "agentes-deploy: $*"; }
fail() {
  say "$*" >&2
  exit 1
}

psql_q() {
  docker compose exec -T postgres psql -U agentes -d agentes -X -q -At -v ON_ERROR_STOP=1 -c "$1"
}
# The migrations the database has, one "<created_at> <hash>" line each, in the order drizzle and the boot guard
# (packages/db/src/migration-guard.ts) read them. Nothing on a database that was never migrated.
journal() {
  t=$(psql_q "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL") || return 1
  case $t in
    f) return 0 ;;
    t) psql_q "SELECT created_at || ' ' || hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id" ;;
    *) return 1 ;;
  esac
}
# The migrations an image knows, as "<when> <hash> <tag>": its journal, hashed the way drizzle does (sha256 of the
# SQL file), so the first two fields compare with journal's lines.
image_journal() {
  docker run --rm --network none --entrypoint bun "$1" -e '
    const fs = require("fs"), crypto = require("crypto"), dir = "/app/packages/db/migrations";
    for (const e of JSON.parse(fs.readFileSync(dir + "/meta/_journal.json", "utf8")).entries) {
      const sql = fs.readFileSync(dir + "/" + e.tag + ".sql").toString();
      console.log(e.when + " " + crypto.createHash("sha256").update(sql).digest("hex") + " " + e.tag);
    }'
}
# Whether file $1's lines are the first lines of file $2.
is_prefix() {
  n=$(wc -l <"$1")
  head -n "$n" "$2" | cmp -s - "$1"
}
count() { wc -l <"$1" | tr -d ' '; }
# The tag of the image's migration at line $1 of its journal.
tag_at() { sed -n "${1}p" "$work/known.tags" | cut -d' ' -f3; }

dump_db() {
  (umask 077 && docker compose exec -T postgres pg_dump -U agentes -Fc agentes >"$1.part") && mv "$1.part" "$1"
}
# Only with the app stopped: refuses while anything else (the backup service's dump, a psql) is connected. Returns 3
# when it refused before touching the database, any other failure after it may have been dropped.
restore_db() {
  docker compose exec -T postgres pg_restore --list <"$1" >/dev/null || {
    say "$1 isn't a readable dump: not restoring" >&2
    return 3
  }
  others=$(psql_q "SELECT count(*) FROM pg_stat_activity WHERE datname = 'agentes' AND pid <> pg_backend_pid()") \
    || return 3
  if [ "$others" != 0 ]; then
    say "$others other connection(s) to the database: not restoring over it" >&2
    return 3
  fi
  docker compose exec -T postgres dropdb -U agentes --force agentes \
    && docker compose exec -T postgres createdb -U agentes agentes \
    && docker compose exec -T postgres pg_restore -U agentes -d agentes --exit-on-error --single-transaction <"$1"
}

# External agents (ADR 0281): a version that predates them would run them with the workspace's model. Before
# such a version serves traffic, every external agent goes on operator hold; a version that has them lifts only
# the holds this script set. Each image says whether it has them by shipping the migration.
has_external_agents() {
  docker run --rm --entrypoint sh "$1" -c 'ls /app/packages/db/migrations | grep -q _external_agents'
}
# SQL from stdin, in one transaction (ADR 0281, rollback).
psql_tx() {
  docker compose exec -T postgres psql -U agentes -d agentes -v ON_ERROR_STOP=1 -q -1 -f -
}
# Before a version without external agents serves traffic: hold them, and mark their OAuth grants as tokens so the
# old consent and code exchange (which pick only kind = 'oauth') can't select them. A no-op before migration 0412.
hold_external_agents() {
  psql_tx <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'agents' AND column_name = 'external') THEN
    UPDATE agents
       SET operator_hold_at = now(), operator_hold_reason = 'rollback.external_agent'
     WHERE external AND operator_hold_at IS NULL;
    UPDATE app_grants SET kind = 'token' WHERE agent_id IS NOT NULL AND kind = 'oauth';
  END IF;
END $$;
SQL
}
# After a healthy version with external agents: restore the grant marks (a connection made meanwhile wins; the
# marked one is revoked with its tokens and subscriptions), then lift only the holds this script set.
release_external_agents() {
  psql_tx <<'SQL'
UPDATE app_grants g SET kind = 'oauth'
 WHERE g.agent_id IS NOT NULL AND g.kind = 'token'
   AND NOT EXISTS (SELECT 1 FROM app_grants o
                    WHERE o.kind = 'oauth' AND o.agent_id = g.agent_id AND o.user_id = g.user_id
                      AND o.org_id = g.org_id AND o.client_id = g.client_id);
UPDATE app_grants SET revoked_at = now(), generation = generation + 1
 WHERE agent_id IS NOT NULL AND kind = 'token' AND revoked_at IS NULL;
UPDATE app_tokens t SET revoked_at = now() FROM app_grants g
 WHERE t.grant_id = g.id AND g.agent_id IS NOT NULL AND g.kind = 'token' AND t.revoked_at IS NULL;
DELETE FROM mcp_event_subscriptions s USING app_grants g
 WHERE s.grant_id = g.id AND g.agent_id IS NOT NULL AND g.kind = 'token';
UPDATE agents SET operator_hold_at = NULL, operator_hold_reason = NULL
 WHERE external AND operator_hold_reason = 'rollback.external_agent';
SQL
}

healthy() {
  i=0
  while [ $i -lt 60 ]; do
    if curl -fsS -o /dev/null "http://127.0.0.1:${HOST_PORT:-3000}/api/health"; then
      return 0
    fi
    i=$((i + 1))
    sleep 5
  done
  return 1
}

prune() {
  ls -1d .deploys/*/ | head -n -$keep_deploys | xargs -r rm -rf
  for d in .deploys/*/; do
    [ -f "$d/pre.dump" ] && echo "$d"
  done | head -n -$keep_dumps | while read -r d; do rm -f "$d"/*.dump; done
  docker image prune -f >/dev/null
}

say "deploying $sha"
[ "$restore" = 1 ] && say "asked to restore the newest local dump this version accepts"
docker pull -q "$app" >/dev/null
docker pull -q "$backup" >/dev/null

# What the database has against what the new image knows. Its boot guard refuses a database with migrations it
# doesn't know (an older version) or that differ from its files.
journal >"$work/applied" || fail "can't read the database's migrations (is postgres up?). Nothing was changed."
image_journal "$app" >"$work/known.tags" || fail "can't read the migrations in $app. Nothing was changed."
[ -s "$work/known.tags" ] || fail "$app lists no migrations. Nothing was changed."
cut -d' ' -f1,2 "$work/known.tags" >"$work/known"
applied_n=$(count "$work/applied")
known_n=$(count "$work/known")

# The newest local dump whose migrations are where both the database's and the new image's start (so that image
# accepts it, and it comes from this database's history).
candidate=
for d in $(ls -1d .deploys/*/ 2>/dev/null | sort -r); do
  if [ -f "$d/pre.dump" ] && [ -f "$d/pre.journal" ] \
    && is_prefix "$d/pre.journal" "$work/known" && is_prefix "$d/pre.journal" "$work/applied"; then
    candidate=${d%/}
    break
  fi
done

if is_prefix "$work/applied" "$work/known"; then
  if [ "$restore" = 1 ]; then
    fail "this version accepts the database as it is ($applied_n migrations, it knows $known_n): there is nothing to restore. Deploy it without restore_from_dump. Nothing was changed."
  fi
  pending=$((known_n - applied_n))
  cp "$work/applied" "$work/base"
else
  if [ "$applied_n" -gt "$known_n" ]; then
    why="the database has $applied_n migrations and this version knows $known_n: a newer version migrated it"
  else
    why="the database's migrations differ from this version's files"
  fi
  if [ "$restore" = 0 ]; then
    if [ -n "$candidate" ]; then
      hint="Deploying it again with restore_from_dump restores $candidate/pre.dump ($(count "$candidate/pre.journal") migrations), losing everything written since that dump."
    else
      hint="No local dump here has migrations it accepts: restore an older backup by hand (SELF_HOSTING.md, Backups and restore), or deploy a newer commit."
    fi
    fail "refusing $sha: $why, and it wouldn't start on it. Going back needs the database as it was before those migrations. $hint Nothing was changed."
  fi
  [ -n "$candidate" ] || fail "refusing $sha: $why, and no local dump here has migrations it accepts. Restore an older backup by hand (SELF_HOSTING.md, Backups and restore). Nothing was changed."
  cp "$candidate/pre.journal" "$work/base"
  pending=$((known_n - $(count "$work/base")))
fi

# Room for the dump (or two, with a restore): no more than the database's size each.
size=$(psql_q "SELECT pg_database_size('agentes')") || fail "can't read the database's size. Nothing was changed."
free=$(($(df -Pk . | awk 'NR == 2 { print $4 }') * 1024))
[ "$free" -gt $((size * (1 + restore) + 536870912)) ] \
  || fail "not enough disk for the dump: the database takes $size bytes and $free are free. Nothing was changed."

stamp=$(date -u +%Y%m%dT%H%M%SZ)
saved=.deploys/$stamp
mkdir -p "$saved"
chmod 700 .deploys "$saved"
cp -p .env docker-compose.yml "$saved/"
[ -f docker-compose.override.yml ] && cp -p docker-compose.override.yml "$saved/"
cp "$work/known.tags" "$saved/new.migrations"
curl -fsSL "https://raw.githubusercontent.com/educup/agentes-chat/$sha/docker-compose.yml" -o "$saved/compose.new"

if grep -Eq '^COMPOSE_PROFILES=.*backup' .env; then
  say "backup before the upgrade"
  docker compose run --rm -T backup now
fi

# The local dump a failed deploy comes back to. When the new version will migrate, or the database is about to be
# replaced, nothing may write after it: the app stops first (it was going to restart anyway).
stopped=0
if [ "$pending" -gt 0 ] || [ "$restore" = 1 ]; then
  say "stopping the app for the dump: this version changes the database"
  docker compose stop agentes
  stopped=1
fi
back_up() {
  [ "$stopped" = 1 ] && docker compose start agentes
  fail "$*"
}
say "dumping the database to $saved/pre.dump"
dump_db "$saved/pre.dump" || back_up "the local dump failed; the previous version runs as before."
journal >"$work/check" && cmp -s "$work/check" "$work/applied" \
  || back_up "the database's migrations changed during the dump; the previous version runs as before."
cp "$work/applied" "$saved/pre.journal"
chmod 600 "$saved"/*

if [ "$restore" = 1 ]; then
  say "restoring $candidate/pre.dump ($(count "$work/base") migrations; the current database is in $saved/pre.dump)"
  rc=0
  restore_db "$candidate/pre.dump" || rc=$?
  [ "$rc" = 3 ] && back_up "the database wasn't touched; the previous version runs as before."
  [ "$rc" = 0 ] && journal >"$work/check" && cmp -s "$work/check" "$work/base" \
    || fail "the restore of $candidate/pre.dump failed: the database may be empty and the app is stopped, on the previous files. Restore $saved/pre.dump (the database as it was) by hand: SELF_HOSTING.md, Backups and restore."
fi

if has_external_agents "$app"; then
  new_knows_external=1
else
  new_knows_external=0
  say "this version predates external agents: holding them first"
  hold_external_agents
fi

set_env() {
  if grep -q "^$1=" .env; then
    sed -i "s|^$1=.*|$1=$2|" .env
  else
    printf '%s=%s\n' "$1" "$2" >>.env
  fi
}
set_env AGENTES_IMAGE "$app"
set_env AGENTES_BACKUP_IMAGE "$backup"
set_env SOURCE_URL "https://github.com/educup/agentes-chat/tree/$sha"
cp "$saved/compose.new" docker-compose.yml
# next's compose file passes BACKUP_AT itself; the stopgap override only covered upstream's.
if grep -q 'BACKUP_AT' docker-compose.yml && [ -f docker-compose.override.yml ]; then
  rm docker-compose.override.yml
fi

docker compose up -d --remove-orphans
if healthy; then
  if [ "$new_knows_external" = 1 ]; then
    release_external_agents
  fi
  say "live: $app"
  prune
  exit 0
fi

# The app didn't answer. Stopped, nothing writes while the database is checked.
say "the app didn't answer in 5 minutes: rolling back to $saved" >&2
docker compose stop agentes
stuck() {
  say "$* The app is stopped, on $sha's files. Before the deploy: $saved (.env, docker-compose.yml, pre.dump)." >&2
  exit 1
}
journal >"$work/after" || stuck "can't read the database's migrations, so it's unknown whether a restore is needed."
# Every migration added since must be one of the new image's, in its order: else something else changed it.
if ! is_prefix "$work/base" "$work/after" || ! is_prefix "$work/after" "$work/known"; then
  stuck "the database's migrations changed in a way this deploy doesn't explain (it has $(count "$work/after")): not restoring over it."
fi
after_n=$(count "$work/after")
if [ "$after_n" -gt "$(count "$work/base")" ] || [ "$restore" = 1 ]; then
  if [ "$restore" = 1 ]; then
    say "putting back the database this deploy replaced" >&2
  else
    say "the new version applied migrations up to $(tag_at "$after_n"), which the previous one refuses: restoring $saved/pre.dump" >&2
  fi
  dump_db "$saved/failed.dump" || stuck "the dump of the failed state failed: not restoring."
  chmod 600 "$saved/failed.dump"
  rc=0
  restore_db "$saved/pre.dump" || rc=$?
  [ "$rc" = 3 ] && stuck "the database wasn't touched: it still has the failed version's migrations, which the previous one refuses."
  [ "$rc" = 0 ] && journal >"$work/check" && cmp -s "$work/check" "$saved/pre.journal" \
    || stuck "the restore of $saved/pre.dump failed or left other migrations: the database may be empty or partial. Restore $saved/pre.dump by hand (SELF_HOSTING.md, Backups and restore); the failed state is in $saved/failed.dump."
  say "restored the database as it was before the deploy (the failed version's writes are in $saved/failed.dump)" >&2
fi

previous=$(sed -n 's/^AGENTES_IMAGE=//p' "$saved/.env")
if [ -n "$previous" ] && has_external_agents "$previous"; then
  previous_knows_external=1
else
  previous_knows_external=0
  say "the previous version predates external agents: holding them first" >&2
  hold_external_agents
fi
cp -p "$saved/.env" .env
cp -p "$saved/docker-compose.yml" docker-compose.yml
[ -f "$saved/docker-compose.override.yml" ] && cp -p "$saved/docker-compose.override.yml" .
docker compose up -d --remove-orphans
if healthy; then
  if [ "$previous_knows_external" = 1 ]; then
    release_external_agents
  fi
  say "rolled back; the previous version answers again" >&2
  prune
else
  say "rolled back, but the app still doesn't answer: check docker compose logs agentes" >&2
fi
exit 1
