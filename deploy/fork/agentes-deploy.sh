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

say() { echo "agentes-deploy: $*"; }
fail() { say "$*" >&2; exit 1; }

trusted() {
  if [ -L "$1" ] || ! test "$2" "$1"; then
    fail "expected a regular file or directory at $1 (no symlinks)"
  fi
  metadata=$(stat -c '%u %a' -- "$1") || fail "cannot inspect permissions on $1"
  if [ "${metadata% *}" != 0 ] || [ "$((0${metadata#* } & 022))" -ne 0 ]; then
    fail "$1 must be root-owned and must not be group/world-writable"
  fi
}

trusted_directory() {
  [ "$(realpath -e -- "$1")" = "$1" ] || fail "$1 must be an absolute, canonical directory"
  parent=$1
  while [ "$parent" != / ]; do
    trusted "$parent" -d
    parent=$(dirname -- "$parent")
  done
  trusted / -d
}

dir=${AGENTES_DIR:-/opt/agentes}
lock=${AGENTES_LOCK:-/run/agentes-deploy.lock}
trusted_directory "$dir"
trusted_directory "$(dirname -- "$lock")"
if [ -e "$lock" ] || [ -L "$lock" ]; then trusted "$lock" -f; fi
exec 9>>"$lock"
trusted "$lock" -f
flock -n 9 || fail "another deploy is running"
cd "$dir"
trusted .env -f
[ "${metadata#* }" = 600 ] || fail ".env must have mode 0600"
trusted docker-compose.yml -f
if [ -e docker-compose.override.yml ] || [ -L docker-compose.override.yml ]; then
  trusted docker-compose.override.yml -f
fi
if [ -e .deploys ] || [ -L .deploys ]; then
  trusted .deploys -d
  unsafe=$(find .deploys -mindepth 1 \( ! -uid 0 -o -perm /022 -o ! \( -type d -o -type f \) \) -print -quit)
  [ -z "$unsafe" ] || fail "untrusted recovery archive entry: $unsafe"
fi

# The existing project takes its name from /opt/agentes. Profiles come from the
# explicit env file, and only the two explicitly named Compose files are loaded.
project=${dir##*/}
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES COMPOSE_REMOVE_ORPHANS
compose() {
  compose_dir=$1
  shift
  if [ -f "$compose_dir/docker-compose.override.yml" ]; then
    set -- -f "$compose_dir/docker-compose.override.yml" "$@"
  fi
  docker compose --project-directory "$dir" -p "$project" --env-file "$compose_dir/.env" \
    -f "$compose_dir/docker-compose.yml" "$@"
}

state=.deploys/state.json
if [ -f "$state" ]; then
  saved_phase=$(jq -er '.phase' "$state") || fail "unreadable $state; inspect before retrying"
  case "$saved_phase" in
    preparing) next_step="inspect any scratch restore and confirm the original stack is still running" ;;
    quiescing|cutover|installing) next_step="check the live and parked OIDs, reopen the intended database and recover the saved files" ;;
    testing|rollback|recovering) next_step="keep ingress closed; inspect the journal, database OIDs and saved recovery archives" ;;
    publishing|reopening_previous) next_step="check the recorded app and ingress; clients may already have written, so do not rewind" ;;
    *) next_step="inspect the database and service state" ;;
  esac
  if jq -e '.exposure_possible == true' "$state" >/dev/null; then
    next_step="public exposure was observed or could not be ruled out; preserve the current database"
  fi
  jq . "$state" >&2
  fail "unfinished deploy ($saved_phase); $next_step; see FORK.md before clearing $state"
fi

app=ghcr.io/educup/agentes:sha-$sha
backup=ghcr.io/educup/agentes-backup:sha-$sha
work=$(mktemp -d .agentes-deploy.XXXXXX)
work=$dir/$work
saved=
sealed=0
report=0
files=previous
phase=
exposure_possible=false
backup_failed=0
trap 'cleanup' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

pg_exec() { docker exec -i "$pg" "$@"; }
sql() { pg_exec psql -U agentes -d "$1" -XqAt -v ON_ERROR_STOP=1 -c "$2"; }
admin() { sql postgres "$1"; }
drop_scratch() { admin "DROP DATABASE IF EXISTS $1" >/dev/null; }
live_oid() { admin "SELECT oid FROM pg_database WHERE datname = 'agentes'"; }

checkpoint() {
  active_oid=$(live_oid) && [ -n "$active_oid" ] || return 1
  write_checkpoint "$@"
}

write_checkpoint() {
  state_tmp=$(mktemp .deploys/.state.XXXXXX) || return 1
  if ! jq -n --arg phase "$1" --arg archive "$saved" --arg project "$project" --arg sha "$sha" \
    --arg original_oid "$original_oid" --arg active_oid "$active_oid" --arg target_oid "${2:-}" \
    --arg parked "$parked" --arg staged "$stage" --arg failed_db "$failed_db" \
    --arg previous "$previous" --arg previous_id "$previous_id" --argjson exposure_possible "$exposure_possible" \
    '{phase:$phase,archive:$archive,project:$project,sha:$sha,original_oid:$original_oid,
      active_oid:$active_oid,target_oid:$target_oid,parked:$parked,staged:$staged,failed_db:$failed_db,
      previous_image:$previous,previous_image_id:$previous_id,exposure_possible:$exposure_possible}' >"$state_tmp" ||
    ! sync -d "$state_tmp" || ! mv -f "$state_tmp" "$state"; then
    rm -f "$state_tmp"
    return 1
  fi
  phase=$1
  sync -d .deploys
}

close_attempt() {
  rm -f "$saved/incomplete" "$state" && phase=
}

unseal() {
  admin 'ALTER DATABASE agentes ALLOW_CONNECTIONS true' || return 1
  sealed=0
}

cleanup() {
  case "$phase" in
    quiescing|cutover|installing|testing)
      recover_unpublished || say "automatic restart was unsafe or failed; inspect $state before retrying" >&2
      ;;
  esac
  if [ "$report" = 1 ]; then
    if [ "$sealed" = 1 ]; then
      unseal || say "could not re-enable connections to agentes; check pg_database from postgres" >&2
    fi
    for scratch in "$clone" "$verify" "$stage"; do
      if ! drop_scratch "$scratch"; then
        say "could not clean up scratch database $scratch" >&2
        scratch_error=1
      fi
    done
    if [ "$phase" = preparing ] && [ "${scratch_error:-0}" = 0 ]; then close_attempt || :; fi
    say "active files: $files; previous files and recovery archives (if complete): $saved" >&2
    if [ -f "$state" ]; then say "unfinished deploy checkpoint: $state ($phase)" >&2; fi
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

loopback_port() {
  jq -er '.services.agentes.ports | select(length == 1) | .[0] |
    select(.host_ip == "127.0.0.1" and .target == 3000 and .protocol == "tcp") |
    .published | tostring | select(test("^[0-9]+$"))' "$1"
}

safe_ingress_config() {
  jq -e '
    all(.services | to_entries[];
      .value.network_mode != "host" and
      (.key == "caddy" or .key == "tailscale" or
        all(.value.ports[]?; .host_ip == "127.0.0.1" or .host_ip == "::1")))' "$1" >/dev/null
}

safe_running_ports() (
  containers=$(docker ps -q --filter "label=com.docker.compose.project=$project") || exit 1
  for container in $containers; do
    docker inspect "$container" >"$work/container.json" || exit 1
    jq -e --slurpfile config "$1" --arg gate "$2" '
      .[0] | .Config.Labels["com.docker.compose.service"] as $service |
      ($config[0].services | has($service)) and
      .HostConfig.NetworkMode != "host" and
      (if $service == "caddy" or $service == "tailscale" then $gate == "open"
       else all(.NetworkSettings.Ports[]? | .[]?;
         .HostIp == "127.0.0.1" or .HostIp == "::1") end)' "$work/container.json" >/dev/null || exit 1
  done
)

image_id() { docker image inspect --format '{{.Id}}' "$1"; }

inspect_app() {
  app_container=$(compose "$dir" ps -q agentes) && [ -n "$app_container" ] || return 1
  docker inspect "$app_container" >"$work/app.json"
}

app_has_loopback() {
  jq -e --arg port "$1" '
    length == 1 and (.[0] | .State.Running and
      ([.NetworkSettings.Ports | to_entries[] | select(.value != null)]
        == [{key:"3000/tcp",value:[{HostIp:"127.0.0.1",HostPort:$port}]}]))' "$work/app.json" >/dev/null
}

app_has_image() {
  jq -e --arg ref "$1" --arg id "$2" '.[0] | .Image == $id and .Config.Image == $ref' "$work/app.json" >/dev/null
}

verify_app() {
  inspect_app && app_has_loopback "$3" && app_has_image "$1" "$2"
}

preserve_exposed_db() {
  # Record the first failed isolation check. A later Docker observation cannot
  # prove that the candidate was isolated before its container or ports vanished.
  exposure_possible=true
  write_checkpoint "$phase" || say "could not persist the exposure flag" >&2
  fail "cannot confirm public ingress was closed; automatic database rewind suppressed"
}

require_isolated_candidate() {
  if [ "$exposure_possible" = true ] || ! safe_running_ports "$work/new.config" closed; then
    preserve_exposed_db
  fi
}

inspect_isolated_app() {
  if ! inspect_app || ! app_has_loopback "$new_port"; then
    preserve_exposed_db
  fi
}

stop_service() {
  if jq -e --arg svc "$1" '.services | has($svc)' "$active_config" >/dev/null; then
    compose "$dir" stop "$1"
  fi
}

stop_writers() {
  stop_service caddy && stop_service tailscale && stop_service agentes && stop_service backup
}

start_services() {
  # Service names come from Compose. Word splitting passes each name as an argument.
  # shellcheck disable=SC2086
  [ -z "$1" ] || compose "$dir" up -d --no-deps $1
}

service_lists() {
  jq -r '[.services | keys[] | select(. != "postgres" and . != "agentes" and . != "backup" and . != "caddy" and . != "tailscale")] | join(" ")' "$1"
  jq -r '[.services | keys[] | select(. == "caddy" or . == "tailscale")] | join(" ")' "$1"
}

resume_backup() {
  if jq -e '.services | has("backup")' "$1" >/dev/null; then
    if ! start_services backup || [ -z "$(compose "$dir" ps --status running -q backup)" ]; then
      backup_failed=1
      say "$2 is live, but the scheduled backup failed to start; inspect the backup service" >&2
    fi
  fi
}

set_env() {
  if grep -q "^$1=" "$staged/.env"; then
    sed -i "s|^$1=.*|$1=$2|" "$staged/.env"
  else
    printf '%s=%s\n' "$1" "$2" >>"$staged/.env"
  fi
}

install_files() {
  files="incomplete file swap"
  install -m 0600 "$1" "$work/env.install" && cp -p "$2" "$work/compose.install" &&
    mv "$work/env.install" .env && mv "$work/compose.install" docker-compose.yml || return 1
  if [ -f "$3" ]; then
    cp -p "$3" "$work/override.install" && mv "$work/override.install" docker-compose.override.yml || return 1
  else
    rm -f docker-compose.override.yml || return 1
  fi
  files=$4
}

# Personal agents (ADR 0283 §11): an image that predates them reads one as an ordinary agent and a person's key as the
# workspace's: before such an image serves the database they are held and those keys parked; an image that has them
# restores both. Phase 4's personal external agents have their own capability (`_personal_external_agents`): before an
# image without it serves the database, their credentials and connections are parked; one with it restores them, before
# the holds lift. The blocks are ADR 0283's, checked against it by packages/engine/test/personal-external-agents.test.ts.
hold_personal_agents() {
  psql_tx <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'agents' AND column_name = 'scope') THEN
    UPDATE agents
       SET operator_hold_at = now(), operator_hold_reason = 'rollback.personal_agent'
     WHERE scope = 'personal' AND operator_hold_at IS NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'provider_credentials'
               AND column_name = 'owner_user_id') THEN
    UPDATE provider_credentials
       SET revoked_at = now(), options = options || '{"rollback":"personal_key"}'::jsonb
     WHERE owner_user_id IS NOT NULL AND revoked_at IS NULL;
  END IF;
END $$;
SQL
}
release_personal_agents() {
  psql_tx <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'provider_credentials'
               AND column_name = 'owner_user_id') THEN
    UPDATE provider_credentials
       SET revoked_at = NULL, options = options - 'rollback'
     WHERE owner_user_id IS NOT NULL AND options->>'rollback' = 'personal_key';
  END IF;
END $$;
UPDATE agents SET operator_hold_at = NULL, operator_hold_reason = NULL
 WHERE scope = 'personal' AND operator_hold_reason = 'rollback.personal_agent';
SQL
}
park_personal_external_agents() {
  psql_tx <<'SQL'
DO $$
BEGIN
  IF to_regclass('public.personal_agent_parked_credentials') IS NOT NULL THEN
    INSERT INTO personal_agent_parked_credentials (agent_id, org_id, external, grants)
    SELECT e.agent_id, e.org_id, to_jsonb(e),
           coalesce((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'generation', g.generation, 'scopes', g.scopes))
                       FROM app_grants g WHERE g.agent_id = e.agent_id AND g.revoked_at IS NULL), '[]'::jsonb)
      FROM external_agents e JOIN agents a ON a.id = e.agent_id
     WHERE a.scope = 'personal'
    ON CONFLICT (agent_id) DO NOTHING;
    DELETE FROM external_agents e USING agents a
     WHERE a.id = e.agent_id AND a.scope = 'personal';
    UPDATE app_grants g SET revoked_at = now(), revoked_by = 'rollback.personal_agent'
      FROM personal_agent_parked_credentials p
     WHERE g.agent_id = p.agent_id AND g.revoked_at IS NULL;
  END IF;
END $$;
SQL
}
restore_personal_external_agents() {
  psql_tx <<'SQL'
DO $$
BEGIN
  IF to_regclass('public.personal_agent_parked_credentials') IS NOT NULL THEN
    UPDATE app_grants g SET revoked_at = now(), revoked_by = NULL, generation = g.generation + 1
      FROM personal_agent_parked_credentials p
     WHERE g.agent_id = p.agent_id
       AND (g.revoked_at IS NULL OR g.revoked_by = 'rollback.personal_agent')
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.grants) k
                        WHERE (k->>'id')::uuid = g.id AND (k->>'generation')::int = g.generation);
    UPDATE app_grants g
       SET revoked_at = NULL, revoked_by = NULL,
           scopes = ARRAY(SELECT jsonb_array_elements_text(k->'scopes'))
      FROM personal_agent_parked_credentials p, jsonb_array_elements(p.grants) k
     WHERE g.agent_id = p.agent_id AND (k->>'id')::uuid = g.id AND (k->>'generation')::int = g.generation
       AND g.revoked_by = 'rollback.personal_agent';
    UPDATE app_tokens t SET revoked_at = now()
      FROM app_grants g, personal_agent_parked_credentials p
     WHERE t.grant_id = g.id AND g.agent_id = p.agent_id AND t.revoked_at IS NULL
       AND (g.revoked_at IS NOT NULL OR t.created_at > p.parked_at);
    DELETE FROM mcp_event_subscriptions s USING app_grants g, personal_agent_parked_credentials p
     WHERE s.grant_id = g.id AND g.agent_id = p.agent_id AND g.revoked_at IS NOT NULL;
    UPDATE oauth_app_requests r SET code_expires_at = now()
      FROM personal_agent_parked_credentials p
     WHERE r.agent_id = p.agent_id AND r.decided_at > p.parked_at
       AND (r.code_expires_at IS NULL OR r.code_expires_at > now());
    DELETE FROM external_agents e USING personal_agent_parked_credentials p WHERE e.agent_id = p.agent_id;
    INSERT INTO external_agents
    SELECT (jsonb_populate_record(NULL::external_agents, p.external ||
             CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = p.external->>'created_by_user_id')
                  THEN '{}'::jsonb ELSE '{"created_by_user_id": null}'::jsonb END)).*
      FROM personal_agent_parked_credentials p JOIN agents a ON a.id = p.agent_id;
    DELETE FROM personal_agent_parked_credentials;
  END IF;
END $$;
SQL
}

release_if_supported() {
  if grep -Eq ' [0-9]+_external_agents$' "$1"; then
    release_external_agents || return 1
  fi
  if grep -Eq ' [0-9]+_personal_external_agents$' "$1"; then
    restore_personal_external_agents || return 1
  fi
  if grep -Eq ' [0-9]+_personal_agents$' "$1"; then
    release_personal_agents || return 1
  fi
}
hold_if_unsupported() {
  if ! grep -Eq ' [0-9]+_external_agents$' "$1"; then
    hold_external_agents || return 1
  fi
  if ! grep -Eq ' [0-9]+_personal_external_agents$' "$1"; then
    park_personal_external_agents || return 1
  fi
  if ! grep -Eq ' [0-9]+_personal_agents$' "$1"; then
    hold_personal_agents || return 1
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

# Resolve the public fork by repository ID so its name can change without breaking deploys.
if ! curl -q -fsS --connect-timeout 5 --max-time 15 \
  "https://api.github.com/repositories/1489106687" -o "$work/repository.json" ||
  ! fork_repo=$(jq -er 'select(.id == 1489106687 and .default_branch == "next" and
    (.full_name == "educup/agentes-chat" or .full_name == "educup/educup-chat" or .full_name == "educup/educup-os")) | .full_name' "$work/repository.json"); then
  fail "cannot resolve the EducUp OS repository; no images pulled or services changed"
fi

# Keep the same comparison as the workflow. GitHub calls next "ahead" when it
# descends from the requested base. Confirm the common ancestor is that base.
if ! curl -q -fsS --connect-timeout 5 --max-time 15 \
  "https://api.github.com/repos/$fork_repo/compare/$sha...next?per_page=1" -o "$work/compare.json" ||
  ! jq -e --arg sha "$sha" '(.status == "identical" or .status == "ahead") and
    .behind_by == 0 and .base_commit.sha == $sha and .merge_base_commit.sha == $sha' "$work/compare.json" >/dev/null; then
  fail "cannot verify $sha is reachable from next; no images pulled or services changed"
fi

say "deploying $sha"
docker pull -q "$app" >/dev/null
docker pull -q "$backup" >/dev/null
app_id=$(image_id "$app")
pg=$(compose "$dir" ps -q postgres)
[ -n "$pg" ] || fail "postgres is not running in the explicit Compose project $project"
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

compose "$dir" config --no-env-resolution --format json >"$work/old.config" ||
  fail "invalid current compose configuration"
expected_previous=$(jq -er '.services.agentes.image' "$work/old.config")
old_port=$(loopback_port "$work/old.config") || fail "current app port must publish only on IPv4 loopback"
if ! inspect_app || ! app_has_loopback "$old_port"; then
  fail "cannot verify the running previous app and its loopback binding"
fi
previous=$(jq -er '.[0].Config.Image | select(length > 0)' "$work/app.json")
previous_id=$(jq -er '.[0].Image | select(length > 0)' "$work/app.json")
if [ "$previous" != "$expected_previous" ] || [ "$(image_id "$previous")" != "$previous_id" ]; then
  fail "running app image disagrees with the Compose reference or its local image ID; resolve the drift before deploying"
fi
image_journal "$previous_id" >"$work/old.tags" || fail "cannot inspect the running previous image $previous_id"
cut -d' ' -f1,2 "$work/old.tags" >"$work/old.known"
is_prefix "$work/applied" "$work/old.known" || fail "the current journal is incompatible with the previous image $previous"
if ! safe_ingress_config "$work/old.config" || ! safe_running_ports "$work/old.config" open; then
  fail "current project has an unexpected container, host networking or public port outside caddy/tailscale"
fi

staged=$work/next
mkdir "$staged"
cp -p .env "$staged/.env"
set_env AGENTES_IMAGE "$app"
set_env AGENTES_BACKUP_IMAGE "$backup"
set_env SOURCE_URL "https://github.com/$fork_repo/tree/$sha"
curl -q -fsSL --connect-timeout 5 --max-time 20 \
  "https://raw.githubusercontent.com/$fork_repo/$sha/docker-compose.yml" -o "$staged/docker-compose.yml"
# next now passes BACKUP_AT directly in compose.
if ! grep -q 'BACKUP_AT' "$staged/docker-compose.yml" && [ -f docker-compose.override.yml ]; then
  cp -p docker-compose.override.yml "$staged/"
fi
compose "$staged" config -q ||
  fail "invalid staged compose configuration"
compose "$staged" config --no-env-resolution --format json >"$work/new.config"
new_port=$(loopback_port "$work/new.config") || fail "staged app port must publish only on IPv4 loopback"
safe_ingress_config "$work/new.config" || fail "staged project publishes a non-loopback port outside caddy/tailscale or uses host networking"
jq -e --arg app "$app" --arg backup "$backup" '
  .services.agentes.image == $app and (.services.backup == null or .services.backup.image == $backup)
' "$work/new.config" >/dev/null || fail "staged image references disagree with the requested SHA"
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
if [ "$restore" = 1 ]; then
  if [ ! -f "$candidate/pre.verified" ] || [ ! -f "$candidate/pre.bytes" ]; then
    fail "$candidate/pre.dump has no verified database size; restore and measure it on an operator machine first (FORK.md)"
  fi
  candidate_size=$(cat "$candidate/pre.bytes")
  case $candidate_size in
    "" | *[!0-9]*) fail "invalid size metadata for $candidate/pre.dump" ;;
  esac
  if [ "${#candidate_size}" -gt 15 ] || [ "$candidate_size" -le 0 ]; then
    fail "invalid size metadata for $candidate/pre.dump"
  fi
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
checkpoint preparing || fail "cannot record the deploy checkpoint"

if [ "$restore" = 1 ]; then
  say "checking $candidate/pre.dump in $stage before stopping services"
  restore_stage "$candidate/pre.dump" "$stage" "$work/base" ||
    fail "staged restore failed or its journal differs; the live database and services are untouched"
  staged_size=$(sql "$stage" "SELECT pg_database_size(current_database())")
  if [ "$staged_size" -gt "$size" ]; then size=$staged_size; fi
  space_available "$size" || fail "not enough disk after staging the restore; live services are untouched"
fi

if jq -e '.services | has("backup")' "$work/old.config" >/dev/null; then
  say "taking the pre-upgrade S3 backup"
  compose "$dir" run --rm -T --no-deps backup now
fi

active_config=$work/old.config
old_other=$(sed -n '1p' "$work/old.services")
old_gates=$(sed -n '2p' "$work/old.services")
new_other=$(sed -n '1p' "$work/new.services")
new_gates=$(sed -n '2p' "$work/new.services")

assert_installed() {
  compose "$dir" config --no-env-resolution --format json >"$work/installed.config" &&
    cmp -s "$work/installed.config" "$1"
}

restart_previous() {
  [ "$(image_id "$previous")" = "$previous_id" ] &&
    install_files "$saved/.env" "$saved/docker-compose.yml" "$saved/docker-compose.override.yml" previous &&
    assert_installed "$work/old.config" &&
    hold_if_unsupported "$work/old.tags" &&
    start_services agentes &&
    verify_app "$previous" "$previous_id" "$old_port" &&
    safe_running_ports "$work/old.config" closed &&
    healthy "$old_port" &&
    release_if_supported "$work/old.tags" &&
    start_services "$old_other" &&
    safe_running_ports "$work/old.config" closed &&
    checkpoint reopening_previous &&
    start_services "$old_gates" || return 1
  resume_backup "$work/old.config" "the previous app"
}

# Called on an unexpected exit before ingress was opened. During startup the
# candidate may already have migrated or written, so never rewind it here.
recover_unpublished() {
  interrupted_phase=$phase
  checkpoint recovering || return 1
  current_oid=$(live_oid) || return 1
  if [ "$interrupted_phase" = quiescing ]; then
    stop_service caddy && stop_service tailscale || return 1
  fi
  if [ "$interrupted_phase" = testing ] || [ "$exposure_possible" = true ]; then
    stop_writers || return 1
    [ "$current_oid" = "$original_oid" ] &&
      journal agentes >"$work/interrupted.journal" &&
      cmp -s "$work/interrupted.journal" "$saved/pre.journal" &&
      catalog agentes >"$work/interrupted.catalog" &&
      cmp -s "$work/interrupted.catalog" "$saved/pre.catalog" || return 1
  elif [ "$current_oid" != "$original_oid" ]; then
    # A manual cutover may already have committed, with the original parked.
    # No candidate process has started yet. PostgreSQL refuses active sessions
    # and keeps the outgoing staged copy available for inspection.
    parked_oid=$(admin "SELECT oid FROM pg_database WHERE datname = '$parked' AND NOT datallowconn") || return 1
    [ "$current_oid" = "${stage_oid:-}" ] && [ "$parked_oid" = "$original_oid" ] || return 1
    checkpoint recovering "$original_oid" || return 1
    sealed=1
    admin 'ALTER DATABASE agentes ALLOW_CONNECTIONS false' && cutover "$parked" "$failed_db" || return 1
    sealed=0
  fi
  unseal && restart_previous && close_attempt || return 1
  say "the original database and previous version are back online" >&2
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
verify_app "$previous" "$previous_id" "$old_port" || fail "the running previous app changed during preflight"
checkpoint quiescing || fail "cannot record the shutdown checkpoint"
: >"$saved/incomplete"
stop_writers || fail "could not stop services"
safe_running_ports "$work/old.config" closed || fail "public ingress did not close"
take_pre_snapshot || fail "could not take and verify the frozen pre-upgrade dump"
say "verified $saved/pre.dump"
if [ "$restore" = 1 ]; then
  stage_oid=$(admin "SELECT oid FROM pg_database WHERE datname = '$stage'")
  if [ -z "$stage_oid" ] || ! checkpoint cutover "$stage_oid"; then fail "cannot record the staged database OID"; fi
  cutover "$stage" "$parked" || fail "staged cutover failed"
  sealed=0
else
  unseal || fail "could not reopen the database for the new version"
fi

rollback() {
  say "$1; checking whether the previous version can restart" >&2
  require_isolated_candidate
  checkpoint rollback || fail "cannot record the rollback checkpoint"
  stop_writers || fail "could not stop all writers; inspect before restoring"
  journal agentes >"$work/after" || fail "cannot read the journal after startup"
  if ! is_prefix "$work/base" "$work/after" || ! is_prefix "$work/after" "$work/known"; then
    fail "the failed deploy does not explain the current journal; app stopped for inspection"
  fi

  if [ "$restore" = 1 ] || ! cmp -s "$work/base" "$work/after"; then
    # Keep the failed state readable offline even after the parked databases are removed.
    failed_size=$(sql agentes "SELECT pg_database_size(current_database())")
    if [ "$failed_size" -lt "$budget_size" ]; then failed_size=$budget_size; fi
    space_available "$failed_size" || fail "not enough disk to archive the failed database; no rollback cutover attempted"
    if ! seal || ! journal "$clone" >"$saved/failed.journal" ||
      ! cmp -s "$saved/failed.journal" "$work/after" || ! dump_clone "$saved/failed.dump" ||
      ! drop_scratch "$clone" || ! verify_dump "$saved/failed.dump" "$saved/failed.journal"; then
      fail "could not take and verify the failed-state dump; app stopped, current database preserved"
    fi
    if [ "$restore" = 1 ]; then
      # The original database was parked intact by the first cutover.
      if ! checkpoint rollback "$original_oid" || ! cutover "$parked" "$failed_db"; then
        fail "could not bring back the parked original database"
      fi
    else
      if ! restore_stage "$saved/pre.dump" "$stage" "$saved/pre.journal" ||
        ! rollback_oid=$(admin "SELECT oid FROM pg_database WHERE datname = '$stage'") ||
        [ -z "$rollback_oid" ] || ! checkpoint rollback "$rollback_oid" || ! cutover "$stage" "$failed_db"; then
        fail "could not stage or cut over the pre-upgrade dump; app stopped, current database preserved"
      fi
    fi
    sealed=0
  elif [ "$pending" -gt 0 ]; then
    if ! catalog agentes >"$saved/failed.catalog" || ! cmp -s "$saved/pre.catalog" "$saved/failed.catalog"; then
      fail "journal unchanged but the catalog changed or could not be checked; app stopped for inspection"
    fi
  fi

  restart_previous || fail "restart of the previous stack did not finish; see the checkpoint"
  drop_scratch "$failed_db" || say "retained $failed_db; see $saved" >&2
  close_attempt
  prune || say "could not finish archive retention" >&2
  fail "rolled back; the previous version is healthy"
}

checkpoint installing || fail "cannot record the file installation checkpoint"
install_files "$staged/.env" "$staged/docker-compose.yml" "$staged/docker-compose.override.yml" "$sha" ||
  fail "installing the staged files failed"
assert_installed "$work/new.config" || fail "installed Compose configuration differs from the validated configuration"
active_config=$work/new.config
checkpoint testing || fail "cannot record the startup checkpoint"
if ! hold_if_unsupported "$work/known.tags" || ! start_services agentes; then
  rollback "new version did not finish startup"
fi
require_isolated_candidate
inspect_isolated_app
healthy "$new_port" || rollback "new app did not become healthy"
inspect_isolated_app
if ! app_has_image "$app" "$app_id" || ! journal agentes >"$work/live" || ! cmp -s "$work/live" "$work/known" ||
  ! release_if_supported "$work/known.tags" || ! start_services "$new_other"; then
  rollback "new version did not finish startup and validation"
fi
require_isolated_candidate

# Once starting ingress is attempted, clients may have written. Any error from
# this point leaves the verified new app and database in place.
checkpoint publishing || fail "cannot record the public ingress checkpoint"
start_services "$new_gates" || fail "new app is healthy, but opening ingress failed; the new database stays active"
resume_backup "$work/new.config" "the new app"
if [ "$restore" = 1 ]; then
  drop_scratch "$parked" || say "retained $parked; see $saved" >&2
fi
close_attempt
prune || say "could not finish archive retention" >&2
say "live: $app"
report=0
[ "$backup_failed" = 0 ] || exit 1
