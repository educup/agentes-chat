#!/bin/sh
# EducUp's fork deploy (FORK.md). The root-owned script receives one forced SSH command:
# "<full SHA of next>" or "<full SHA of next> --restore-from-dump".
set -eu
umask 077

usage() {
  echo "usage: agentes-deploy <full commit SHA of next> [--restore-from-dump]" >&2
  exit 2
}

if [ $# -lt 1 ] || [ $# -gt 2 ]; then usage; fi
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
[ "${#sha}" -eq 40 ] || usage

dir=${AGENTES_DIR:-/opt/agentes}
cd "$dir"
dir=$(pwd -P)
exec 9>"${AGENTES_LOCK:-/run/agentes-deploy.lock}"
flock -n 9 || { echo "agentes-deploy: another deploy is running" >&2; exit 1; }

say() { echo "agentes-deploy: $*"; }
fail() { say "$*" >&2; exit 1; }

app=ghcr.io/educup/agentes:sha-$sha
backup=ghcr.io/educup/agentes-backup:sha-$sha
work=$(mktemp -d .agentes-deploy.XXXXXX)
work=$dir/$work
saved=
sealed=0
report=0
files=previous
trap 'cleanup' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

pg_exec() { docker exec -i "$pg" "$@"; }
sql() { pg_exec psql -U agentes -d "$1" -XqAt -v ON_ERROR_STOP=1 -c "$2"; }
admin() { sql postgres "$1"; }
drop_scratch() { admin "DROP DATABASE IF EXISTS $1" >/dev/null; }

unseal() {
  admin 'ALTER DATABASE agentes ALLOW_CONNECTIONS true' || return 1
  sealed=0
}

cleanup() {
  if [ "$report" = 1 ]; then
    if [ "$sealed" = 1 ]; then
      unseal || say "could not re-enable connections to agentes; check pg_database from postgres" >&2
    fi
    for scratch in "$clone" "$verify" "$stage"; do
      drop_scratch "$scratch" || say "could not clean up scratch database $scratch" >&2
    done
    say "active files: $files; previous files and recovery archives (if complete): $saved" >&2
    say "databases (name, OID, accepts connections):" >&2
    admin "SELECT datname, oid, datallowconn FROM pg_database WHERE datname = 'agentes' OR datname LIKE 'agentes_%' ORDER BY datname" >&2 || :
  fi
  rm -rf "$work"
}

journal() {
  exists=$(sql "$1" "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL") || return 1
  case $exists in
    f) return 0 ;;
    t) sql "$1" "SELECT created_at || ' ' || hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id" ;;
    *) return 1 ;;
  esac
}

# Use Drizzle's hashes and enforce the same timestamp ordering as the boot guard.
image_journal() {
  docker run --rm --network none --entrypoint bun "$1" -e '
    const fs = require("fs"), crypto = require("crypto"), dir = "/app/packages/db/migrations";
    const { entries } = JSON.parse(fs.readFileSync(dir + "/meta/_journal.json", "utf8"));
    if (!entries.length) throw new Error("empty migration journal");
    let previous = -Infinity;
    for (const { tag, when } of entries) {
      if (!Number.isSafeInteger(when) || when <= previous) throw new Error("migration timestamp out of order: " + tag);
      if (!/^[a-z0-9_]+$/i.test(tag)) throw new Error("invalid migration tag: " + tag);
      previous = when;
      const sql = fs.readFileSync(dir + "/" + tag + ".sql").toString();
      console.log(when + " " + crypto.createHash("sha256").update(sql).digest("hex") + " " + tag);
    }'
}

is_prefix() {
  n=$(wc -l <"$1")
  head -n "$n" "$2" | cmp -s - "$1"
}
count() { wc -l <"$1" | tr -d ' '; }

# Stop the app and every known ingress/backup service before sealing. A sealed database
# accepts no new connections, including from the owner. Cloning requires zero sessions
# (and zero prepared transactions) and gives pg_dump a private, stable source.
seal() {
  sealed=1
  admin 'ALTER DATABASE agentes ALLOW_CONNECTIONS false' || return 1
  busy=$(admin "SELECT count(*) FROM pg_stat_activity WHERE datname = 'agentes'") || return 1
  [ "$busy" = 0 ] || { say "$busy unexpected connection(s) to agentes; refusing cutover" >&2; return 1; }
  admin "CREATE DATABASE $clone TEMPLATE agentes"
}

dump_clone() {
  pg_exec pg_dump -U agentes -Fc "$clone" >"$1.part" && mv "$1.part" "$1"
}

# A TOC listing alone cannot detect a truncated archive. Fill a fresh database in
# one transaction and verify its actual journal before using the archive.
restore_stage() {
  admin "CREATE DATABASE $2 TEMPLATE template0" &&
    pg_exec pg_restore -U agentes -d "$2" --exit-on-error --single-transaction <"$1" &&
    journal "$2" >"$work/restored" &&
    cmp -s "$work/restored" "$3"
}

verify_dump() {
  restore_stage "$1" "$verify" "$2" && drop_scratch "$verify"
}

# The production name never disappears: both renames commit together. PostgreSQL
# refuses a rename with outstanding sessions. The outgoing DB stays sealed.
cutover() {
  pg_exec psql -U agentes -d postgres -Xq -v ON_ERROR_STOP=1 -1 -f - <<SQL
ALTER DATABASE agentes RENAME TO $2;
ALTER DATABASE $1 RENAME TO agentes;
ALTER DATABASE agentes ALLOW_CONNECTIONS true;
SQL
}

# pg_dump omits invalid indexes, so track those separately from the SQL definitions.
catalog() {
  pg_exec pg_dump -U agentes --schema-only --restrict-key=agentesdeploy "$1" &&
    sql "$1" "SELECT n.nspname, c.relname, i.indisvalid, i.indisready, i.indislive
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT (i.indisvalid AND i.indisready AND i.indislive)
      ORDER BY n.nspname, c.relname"
}

# SQL from stdin, in one transaction (ADR 0281, rollback).
psql_tx() {
  pg_exec psql -U agentes -d agentes -Xq -v ON_ERROR_STOP=1 -1 -f -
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
  deadline=$(($(date +%s) + 300))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if status=$(curl -q -fsS --noproxy '*' --connect-timeout 2 --max-time 3 -o /dev/null \
      -w '%{http_code}' "http://127.0.0.1:$1/api/health") && [ "$status" = 200 ]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

list_deploys() {
  if [ -d .deploys ]; then
    find .deploys -mindepth 1 -maxdepth 1 -type d -name '20*' | LC_ALL=C sort -r
  fi
}

prune() {
  list_deploys >"$work/deploys"
  : >"$work/boundaries"
  position=0
  while IFS= read -r archive; do
    position=$((position + 1))
    if [ -f "$archive/pre.verified" ] && [ -f "$archive/pre.dump" ] && [ -f "$archive/pre.journal" ]; then
      boundary=$(sha256sum <"$archive/pre.journal") || return 1
      if [ "$(count "$work/boundaries")" -lt 5 ] && ! grep -Fxq "$boundary" "$work/boundaries"; then
        printf '%s\n' "$boundary" >>"$work/boundaries"
        continue
      fi
    elif [ -f "$archive/pre.dump" ]; then
      # Keep legacy archives until they can be verified on demand.
      continue
    fi
    if [ -f "$archive/failed.dump" ] || [ -f "$archive/incomplete" ]; then
      continue
    fi
    if [ "$position" -le 10 ]; then
      rm -f "$archive/pre.dump" "$archive/pre.verified"
    else
      rm -rf "$archive"
    fi
  done <"$work/deploys"
}

compose_config() {
  if [ -f "$3" ]; then
    docker compose --project-directory "$dir" --env-file "$1" -f "$2" -f "$3" config "$4"
  else
    docker compose --project-directory "$dir" --env-file "$1" -f "$2" config "$4"
  fi
}

loopback_port() {
  jq -er '.services.agentes.ports | select(length == 1) | .[0] |
    select(.host_ip == "127.0.0.1" and .target == 3000 and .protocol == "tcp") |
    .published | select(test("^[0-9]+$"))' "$1"
}

stop_service() {
  if jq -e --arg svc "$1" '.services | has($svc)' "$active_config" >/dev/null; then
    docker compose stop "$1"
  fi
}

stop_writers() {
  stop_service caddy && stop_service tailscale && stop_service agentes && stop_service backup
}

start_services() {
  # Service names come from Compose. Word splitting passes each name as an argument.
  # shellcheck disable=SC2086
  [ -z "$1" ] || docker compose up -d --no-deps $1
}

service_lists() {
  jq -r '[.services | keys[] | select(. != "postgres" and . != "agentes" and . != "caddy" and . != "tailscale")] | join(" ")' "$1"
  jq -r '[.services | keys[] | select(. == "caddy" or . == "tailscale")] | join(" ")' "$1"
}

set_env() {
  if grep -q "^$1=" "$work/new.env"; then
    sed -i "s|^$1=.*|$1=$2|" "$work/new.env"
  else
    printf '%s=%s\n' "$1" "$2" >>"$work/new.env"
  fi
}

install_files() {
  files="incomplete file swap"
  cp -p "$1" "$work/env.install" && cp -p "$2" "$work/compose.install" &&
    mv "$work/env.install" .env && mv "$work/compose.install" docker-compose.yml || return 1
  if [ -f "$3" ]; then
    cp -p "$3" "$work/override.install" && mv "$work/override.install" docker-compose.override.yml || return 1
  else
    rm -f docker-compose.override.yml || return 1
  fi
  files=$4
}

release_if_supported() {
  if grep -Eq ' [0-9]+_external_agents$' "$1"; then
    release_external_agents
  fi
}
hold_if_unsupported() {
  if ! grep -Eq ' [0-9]+_external_agents$' "$1"; then
    hold_external_agents
  fi
}

space_available() {
  # Budget two archives, the scratch clone and staged copies, with room for WAL.
  # Charge the combined budget on both filesystems, which may share a device.
  required=$(($1 * 5 + 536870912))
  host_free=$(df -Pk . | awk 'NR == 2 { print $4 * 1024 }' OFMT=%.0f)
  # Expand PGDATA in the PostgreSQL container.
  # shellcheck disable=SC2016
  pg_free=$(pg_exec sh -c 'df -Pk "$PGDATA"' | awk 'NR == 2 { print $4 * 1024 }' OFMT=%.0f)
  [ "${host_free:-0}" -gt "$required" ] && [ "${pg_free:-0}" -gt "$required" ]
}

# Keep the same comparison as the workflow. GitHub calls next "ahead" when it
# descends from the requested base. Confirm the common ancestor is that base.
if ! curl -q -fsS --connect-timeout 5 --max-time 15 \
  "https://api.github.com/repos/educup/agentes-chat/compare/$sha...next?per_page=1" -o "$work/compare.json" ||
  ! jq -e --arg sha "$sha" '(.status == "identical" or .status == "ahead") and
    .behind_by == 0 and .base_commit.sha == $sha and .merge_base_commit.sha == $sha' "$work/compare.json" >/dev/null; then
  fail "cannot verify $sha is reachable from next; no images pulled or services changed"
fi

say "deploying $sha"
docker pull -q "$app" >/dev/null
docker pull -q "$backup" >/dev/null
pg=$(docker compose ps -q postgres)
[ -n "$pg" ] || fail "postgres is not running"
journal agentes >"$work/applied" || fail "cannot read the database journal"
image_journal "$app" >"$work/known.tags" || fail "cannot inspect $app"
cut -d' ' -f1,2 "$work/known.tags" >"$work/known"

if is_prefix "$work/applied" "$work/known"; then
  [ "$restore" = 0 ] || fail "this version already accepts the database; deploy it without restore_from_dump"
  cp "$work/applied" "$work/base"
else
  candidate=
  list_deploys >"$work/deploys"
  while IFS= read -r archive; do
    if [ -f "$archive/pre.dump" ] && [ -f "$archive/pre.journal" ] &&
      is_prefix "$archive/pre.journal" "$work/known" && is_prefix "$archive/pre.journal" "$work/applied"; then
      candidate=$archive
      break
    fi
  done <"$work/deploys"
  [ -n "$candidate" ] || fail "$sha does not accept this journal and no compatible local dump exists; see SELF_HOSTING.md, Backups and restore"
  [ "$restore" = 1 ] || fail "$sha does not accept this journal; restore_from_dump selects $candidate/pre.dump and moves later writes out of the live database"
  cp "$candidate/pre.journal" "$work/base"
fi
pending=$(($(count "$work/known") - $(count "$work/base")))

docker compose config -q || fail "invalid current compose configuration"
docker compose config --format json >"$work/old.config"
previous=$(jq -er '.services.agentes.image' "$work/old.config")
image_journal "$previous" >"$work/old.tags" || fail "cannot inspect the previous image $previous"
cut -d' ' -f1,2 "$work/old.tags" >"$work/old.known"
is_prefix "$work/applied" "$work/old.known" || fail "the current journal is incompatible with the previous image $previous"
old_port=$(loopback_port "$work/old.config") || fail "current app port must publish only on IPv4 loopback"

cp -p .env "$work/new.env"
set_env AGENTES_IMAGE "$app"
set_env AGENTES_BACKUP_IMAGE "$backup"
set_env SOURCE_URL "https://github.com/educup/agentes-chat/tree/$sha"
curl -q -fsSL --connect-timeout 5 --max-time 20 \
  "https://raw.githubusercontent.com/educup/agentes-chat/$sha/docker-compose.yml" -o "$work/compose.new"
# next now passes BACKUP_AT directly in compose.
if ! grep -q 'BACKUP_AT' "$work/compose.new" && [ -f docker-compose.override.yml ]; then
  cp -p docker-compose.override.yml "$work/override.new"
fi
compose_config "$work/new.env" "$work/compose.new" "$work/override.new" -q ||
  fail "invalid staged compose configuration"
compose_config "$work/new.env" "$work/compose.new" "$work/override.new" --format=json >"$work/new.config"
new_port=$(loopback_port "$work/new.config") || fail "staged app port must publish only on IPv4 loopback"
for config in old new; do
  jq -eS '[.name, .services.postgres, (.volumes // {} | .pgdata)] | select(.[1] != null)' \
    "$work/$config.config" >"$work/$config.postgres"
  service_lists "$work/$config.config" >"$work/$config.services"
done
cmp -s "$work/old.postgres" "$work/new.postgres" ||
  fail "staged compose changes the PostgreSQL service or its project/volume; plan that change separately"

original_oid=$(admin "SELECT oid FROM pg_database WHERE datname = 'agentes' AND datallowconn") ||
  fail "cannot inspect the live database"
[ -n "$original_oid" ] || fail "agentes is missing or sealed; inspect the previous deploy before retrying"
# Logical restores use the stock Compose database settings. Custom database-level
# ACLs or role defaults would otherwise silently disappear on replacement.
stock=$(admin "SELECT d.datacl IS NULL AND d.datconnlimit = -1 AND d.datdba = current_user::regrole
    AND ROW(d.encoding, d.datlocprovider, d.datcollate, d.datctype, d.datlocale, d.dattablespace)
      IS NOT DISTINCT FROM ROW(t.encoding, t.datlocprovider, t.datcollate, t.datctype, t.datlocale, t.dattablespace)
    AND NOT EXISTS (SELECT 1 FROM pg_db_role_setting WHERE setdatabase = d.oid)
  FROM pg_database d CROSS JOIN pg_database t WHERE d.datname = 'agentes' AND t.datname = 'template0'")
[ "$stock" = t ] || fail "agentes has custom database settings; use an operator-planned restore"
size=$(sql agentes "SELECT pg_database_size(current_database())")
budget_size=$size
if [ "$restore" = 1 ] && [ -f "$candidate/pre.bytes" ]; then
  candidate_size=$(cat "$candidate/pre.bytes")
  case $candidate_size in
    "" | *[!0-9]*) fail "invalid size metadata for $candidate/pre.dump" ;;
  esac
  if [ "$candidate_size" -gt "$budget_size" ]; then budget_size=$candidate_size; fi
fi
space_available "$budget_size" || fail "not enough disk for staged databases, two dumps and WAL"

mkdir -p .deploys
chmod 700 .deploys
stamp=$(date -u +%Y%m%dT%H%M%SZ)
saved=$(mktemp -d ".deploys/${stamp}_XXXXXX")
db_stamp=$(date -u +%Y%m%dt%H%M%Sz)_$$
clone=agentes_clone_$db_stamp
stage=agentes_restore_$db_stamp
verify=agentes_verify_$db_stamp
parked=agentes_prev_$db_stamp
failed_db=agentes_failed_$db_stamp
[ "$(admin "SELECT count(*) FROM pg_database WHERE datname IN ('$clone','$stage','$verify','$parked','$failed_db')")" = 0 ] ||
  fail "scratch database names already exist; inspect a previous deploy"
cp -p .env docker-compose.yml "$saved/"
if [ -f docker-compose.override.yml ]; then cp -p docker-compose.override.yml "$saved/"; fi
cp "$work/known.tags" "$saved/new.migrations"
report=1

if [ "$restore" = 1 ]; then
  say "checking $candidate/pre.dump in $stage before stopping services"
  restore_stage "$candidate/pre.dump" "$stage" "$work/base" ||
    fail "staged restore failed or its journal differs; the live database and services are untouched"
  : >"$candidate/pre.verified"
  staged_size=$(sql "$stage" "SELECT pg_database_size(current_database())")
  printf '%s\n' "$staged_size" >"$candidate/pre.bytes"
  if [ "$staged_size" -gt "$size" ]; then size=$staged_size; fi
  space_available "$size" || fail "not enough disk after staging the restore; live services are untouched"
fi

if jq -e '.services | has("backup")' "$work/old.config" >/dev/null; then
  say "taking the pre-upgrade S3 backup"
  docker compose run --rm -T --no-deps backup now
fi

active_config=$work/old.config
old_other=$(sed -n '1p' "$work/old.services")
old_gates=$(sed -n '2p' "$work/old.services")
new_other=$(sed -n '1p' "$work/new.services")
new_gates=$(sed -n '2p' "$work/new.services")

resume_original() {
  say "$*" >&2
  if [ "$sealed" = 1 ]; then unseal || fail "could not reopen the original database"; fi
  [ "$(admin "SELECT oid FROM pg_database WHERE datname = 'agentes'")" = "$original_oid" ] ||
    fail "could not confirm the original database is active; inspect before restarting services"
  if ! start_services agentes || ! healthy "$old_port" || ! start_services "$old_other" || ! start_services "$old_gates"; then
    fail "the original database is active on the previous files, but restart failed"
  fi
  rm -f "$saved/incomplete"
  fail "the original database and previous version are back online"
}

take_pre_snapshot() {
  seal &&
    journal "$clone" >"$saved/pre.journal" &&
    cmp -s "$saved/pre.journal" "$work/applied" &&
    catalog "$clone" >"$saved/pre.catalog" &&
    sql "$clone" "SELECT pg_database_size(current_database())" >"$saved/pre.bytes" &&
    dump_clone "$saved/pre.dump" &&
    drop_scratch "$clone" &&
    verify_dump "$saved/pre.dump" "$saved/pre.journal" &&
    touch "$saved/pre.verified"
}

say "closing public ingress and stopping the app and scheduled backup"
: >"$saved/incomplete"
stop_writers || resume_original "could not stop services"
take_pre_snapshot || resume_original "could not take and verify the frozen pre-upgrade dump"
say "verified $saved/pre.dump"
if [ "$restore" = 1 ]; then
  cutover "$stage" "$parked" || resume_original "staged cutover failed"
  sealed=0
else
  unseal || fail "could not reopen the database for the new version"
fi

rollback() {
  say "$1; checking whether the previous version can restart" >&2
  if [ "$attempted" = 1 ]; then
    stop_writers || fail "could not stop all writers; inspect before restoring"
  fi
  journal agentes >"$work/after" || fail "cannot read the journal after startup"
  if ! is_prefix "$work/base" "$work/after" || ! is_prefix "$work/after" "$work/known"; then
    fail "the failed deploy does not explain the current journal; app stopped for inspection"
  fi

  if [ "$restore" = 1 ] || ! cmp -s "$work/base" "$work/after"; then
    # Keep the failed state readable offline even after the parked databases are removed.
    if ! seal || ! journal "$clone" >"$saved/failed.journal" ||
      ! cmp -s "$saved/failed.journal" "$work/after" || ! dump_clone "$saved/failed.dump" ||
      ! drop_scratch "$clone" || ! verify_dump "$saved/failed.dump" "$saved/failed.journal"; then
      fail "could not take and verify the failed-state dump; app stopped, current database preserved"
    fi
    if [ "$restore" = 1 ]; then
      # The original database was parked intact by the first cutover.
      cutover "$parked" "$failed_db" || fail "could not bring back the parked original database"
    else
      if ! restore_stage "$saved/pre.dump" "$stage" "$saved/pre.journal" || ! cutover "$stage" "$failed_db"; then
        fail "could not stage or cut over the pre-upgrade dump; app stopped, current database preserved"
      fi
    fi
    sealed=0
  elif [ "$pending" -gt 0 ]; then
    if ! catalog agentes >"$saved/failed.catalog" || ! cmp -s "$saved/pre.catalog" "$saved/failed.catalog"; then
      fail "journal unchanged but the catalog changed or could not be checked; app stopped for inspection"
    fi
  fi

  install_files "$saved/.env" "$saved/docker-compose.yml" "$saved/docker-compose.override.yml" previous ||
    fail "could not restore the previous files"
  if ! hold_if_unsupported "$work/old.tags" || ! start_services agentes ||
    ! healthy "$old_port" || ! release_if_supported "$work/old.tags" || ! start_services "$old_other"; then
    fail "previous files restored, but recovery startup failed; public ingress stays closed"
  fi
  start_services "$old_gates" || fail "previous app is healthy, but restarting ingress failed"
  drop_scratch "$failed_db" || say "retained $failed_db; see $saved" >&2
  rm -f "$saved/incomplete"
  prune || say "could not finish archive retention" >&2
  fail "rolled back; the previous version is healthy"
}

attempted=0
install_files "$work/new.env" "$work/compose.new" "$work/override.new" "$sha" ||
  rollback "installing the staged files failed"
active_config=$work/new.config
attempted=1
if ! hold_if_unsupported "$work/known.tags" || ! start_services agentes || ! healthy "$new_port" ||
  ! journal agentes >"$work/live" || ! cmp -s "$work/live" "$work/known" ||
  ! release_if_supported "$work/known.tags" || ! start_services "$new_other"; then
  rollback "new version did not finish startup and validation"
fi

# Once starting ingress is attempted, clients may have written. Any error from
# this point leaves the verified new app and database in place.
start_services "$new_gates" || fail "new app is healthy, but opening ingress failed; the new database stays active"
if [ "$restore" = 1 ]; then
  drop_scratch "$parked" || say "retained $parked; see $saved" >&2
fi
rm -f "$saved/incomplete"
prune || say "could not finish archive retention" >&2
say "live: $app"
report=0
