#!/usr/bin/env bash
# Verify an EducUp backup in disposable Postgres on an operator machine. See FORK.md.
set +x
set -euo pipefail
umask 077

usage() {
  echo "Usage: restore-drill.sh [--dump agentes-YYYYMMDD-HHMMSS.dump.age] [--sha FULL_SHA]"
}

fail() {
  printf 'restore drill: %s\n' "$*" >&2
  exit 1
}

dump=
sha=
while (( $# )); do
  case "$1" in
    --dump) [[ -n ${2:-} && -z $dump ]] || fail 'specify one dump name'; dump=$2; shift 2 ;;
    --sha) [[ -n ${2:-} && -z $sha ]] || fail 'specify one commit SHA'; sha=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

dump_pattern='^agentes-[0-9]{8}-[0-9]{6}\.dump\.age$'
sha_pattern='^[a-f0-9]{40}$'
[[ -z $dump || $dump =~ $dump_pattern ]] || fail 'invalid encrypted dump name'
[[ -z $sha || $sha =~ $sha_pattern ]] || fail '--sha requires a full lowercase commit SHA'

for cmd in age aws cmp date docker git jq openssl sha256sum; do
  command -v "$cmd" >/dev/null || fail "missing command: $cmd"
done

# A remote Docker context could send the dump off this machine.
if [[ -n ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]]; then
  docker_host=$DOCKER_HOST
else
  docker_host=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
[[ $docker_host == unix://* ]] || fail 'use a local Docker daemon over a Unix socket'

repo=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
bucket=educup-agentes-chat-backups
aws_read=(aws --profile educup --region us-east-1 --no-cli-pager --no-cli-auto-prompt)
migrations=packages/db/migrations

if [[ -z $sha ]]; then
  command -v gh >/dev/null || fail 'install gh or specify --sha'
  fork=$(gh api repositories/1489106687 --jq .full_name) ||
    fail 'could not resolve the EducUp Chat repository; use --sha with a verified commit'
  run=$(gh run list --repo "$fork" --workflow fork-deploy.yml --event workflow_dispatch \
    --limit 1 --json databaseId,conclusion \
    --jq '.[] | select(.conclusion == "success") | .databaseId') ||
    fail 'could not query Fork deploy in Actions; use --sha with a verified commit'
  [[ -n $run ]] || fail 'the latest Fork deploy did not succeed or is still running; verify the deployed SHA and use --sha'
  # The workflow head may differ from its explicit sha input. Use the image the deploy reported live.
  log=$(gh run view "$run" --repo "$fork" --log) || fail 'could not read the deploy log; use --sha'
  sha=$(sed -nE 's/.*agentes-deploy: live: ghcr\.io\/educup\/agentes:sha-([a-f0-9]{40})[[:space:]]*$/\1/p' <<<"$log")
  [[ $sha =~ $sha_pattern ]] || fail 'could not identify one live image in the deploy log; use --sha'
fi

git -C "$repo" cat-file -e "$sha:$migrations/meta/_journal.json" 2>/dev/null ||
  fail "missing migration journal for $sha; run git fetch origin next"
postgres_image=$(awk '
  /^  postgres:$/ { postgres = 1; next }
  postgres && /^  [^ ]/ { exit }
  postgres && $1 == "image:" { print $2; exit }
' "$repo/docker-compose.yml")
[[ $postgres_image == pgvector/pgvector:*-pg18@sha256:* ]] ||
  fail 'could not identify the pinned Postgres 18 + pgvector image in docker-compose.yml'

if [[ -z $dump ]]; then
  dump=$("${aws_read[@]}" s3api list-objects-v2 --bucket "$bucket" --prefix agentes- --output json |
    jq -r --arg pattern "$dump_pattern" '[.Contents[]?.Key | select(test($pattern))] | max // empty') ||
    fail 'could not list encrypted backups'
  [[ -n $dump ]] || fail 'no encrypted backups found'
fi

stamp=${dump#agentes-}
dump_time="${stamp:0:4}-${stamp:4:2}-${stamp:6:2} ${stamp:9:2}:${stamp:11:2}:${stamp:13:2}"
dump_epoch=$(date -u -d "$dump_time" +%s) || fail 'invalid backup timestamp'
now=$(date -u +%s)
age_seconds=$((now - dump_epoch))
(( age_seconds >= 0 )) || fail 'backup timestamp is in the future'
printf 'Backup %s (%dh %02dm old, UTC timestamp)\n' "$dump" \
  "$((age_seconds / 3600))" "$((age_seconds / 60 % 60))"
if (( age_seconds > 26 * 3600 )); then
  printf 'Warning: the backup is older than 26 hours.\n' >&2
fi
printf 'Expected app image ghcr.io/educup/agentes:sha-%s\n' "$sha"

tmp=$(mktemp -d "${TMPDIR:-/tmp}/agentes-restore-drill.XXXXXXXX")
volume=${tmp##*/}
volume_created=false

cleanup() {
  local result=$?
  trap '' HUP INT TERM
  if [[ -s $tmp/container.id ]]; then
    docker rm --force --volumes "$(cat "$tmp/container.id")" >/dev/null || result=1
  fi
  if "$volume_created"; then
    docker volume rm "$volume" >/dev/null || result=1
  fi
  rm -rf -- "$tmp" || result=1
  if (( result == 0 )); then
    echo 'Restore drill passed. Temporary files, container and volume removed.'
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The app Dockerfile copies these files verbatim. Drizzle records each file's SHA-256 and journal time.
git -C "$repo" show "$sha:$migrations/meta/_journal.json" |
  jq -er '.entries[] |
    if (.tag | test("^[A-Za-z0-9_-]+$")) and (.when | type == "number")
    then [.tag, .when] | @tsv
    else error("invalid migration journal entry")
    end' >"$tmp/journal.tsv" || fail 'could not read the expected migration journal'
while IFS=$'\t' read -r tag when; do
  digest=$(git -C "$repo" show "$sha:$migrations/$tag.sql" | sha256sum) ||
    fail "could not hash migration $tag from $sha"
  printf '%s\t%s\n' "$when" "${digest%% *}"
done <"$tmp/journal.tsv" >"$tmp/expected"

password=$(openssl rand -hex 32)
docker volume create --label io.educup.agentes.restore-drill=true "$volume" >/dev/null
volume_created=true
POSTGRES_PASSWORD=$password docker create --cidfile "$tmp/container.id" --name "$volume" \
  --label io.educup.agentes.restore-drill=true --memory 6g --memory-swap 6g --shm-size 1g \
  --publish 127.0.0.1::5432 --mount "type=volume,src=$volume,dst=/var/lib/postgresql" \
  -e POSTGRES_USER=agentes -e POSTGRES_DB=agentes -e POSTGRES_PASSWORD "$postgres_image" >/dev/null
unset password
container=$(cat "$tmp/container.id")
docker start "$container" >/dev/null
port=$(docker port "$container" 5432/tcp)
[[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]] || fail 'Postgres must bind to a loopback port only'
printf 'Disposable Postgres listening on %s\n' "$port"
# Check over TCP inside the container. The image's init server only listens on the Unix socket.
for ((attempt = 0; attempt < 60; attempt++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U agentes -d agentes >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
(( attempt < 60 )) || fail 'Postgres did not become ready'

"${aws_read[@]}" s3 cp "s3://$bucket/$dump" "$tmp/backup.dump.age" --only-show-errors ||
  fail 'could not download the backup'
# The key goes straight from the AWS response into a mode-600 file. Keep parser/age errors private.
"${aws_read[@]}" secretsmanager get-secret-value --secret-id educup/agentes-chat \
  --query SecretString --output json 2>/dev/null |
  jq -er 'fromjson | .BACKUP_AGE_PRIVATE_KEY | strings | select(length > 0)' >"$tmp/age.key" 2>/dev/null ||
  fail 'could not read the age identity from Secrets Manager'
age --decrypt --identity "$tmp/age.key" --output "$tmp/backup.dump" "$tmp/backup.dump.age" 2>/dev/null ||
  fail 'age could not decrypt the backup'
rm -- "$tmp/age.key" "$tmp/backup.dump.age"

# Errors can include row contents. Keep them in the private temporary directory until cleanup.
docker exec -i "$container" pg_restore -U agentes -d agentes --exit-on-error \
  <"$tmp/backup.dump" 2>"$tmp/restore.err" || fail 'pg_restore failed (details may contain backup data)'
rm -- "$tmp/backup.dump"

psql_args=(psql -X -qAt -U agentes -d agentes -v ON_ERROR_STOP=1)
docker exec -i "$container" "${psql_args[@]}" -F $'\t' >"$tmp/counts" 2>"$tmp/check.err" <<'SQL' ||
SELECT 'users', count(*) FROM public.users
UNION ALL SELECT 'organizations', count(*) FROM public.organizations
UNION ALL SELECT 'channels', count(*) FROM public.channels
UNION ALL SELECT 'messages', count(*) FROM public.messages
UNION ALL SELECT 'agents', count(*) FROM public.agents;
SQL
  fail 'could not count rows in required tables'
empty=false
while IFS=$'\t' read -r table count; do
  printf '  %s: %s\n' "$table" "$count"
  [[ $count =~ ^[1-9][0-9]*$ ]] || empty=true
done <"$tmp/counts"
[[ $empty == false ]] || fail 'one or more required tables have no rows'

vector=$(docker exec "$container" "${psql_args[@]}" \
  -c "SELECT extversion FROM pg_extension WHERE extname = 'vector'" 2>"$tmp/check.err") ||
  fail 'could not read the pgvector version'
[[ -n $vector ]] || fail 'the pgvector extension is missing'
printf 'pgvector %s restored\n' "$vector"

docker exec "$container" "${psql_args[@]}" -F $'\t' \
  -c 'SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id' \
  >"$tmp/applied" 2>"$tmp/check.err" || fail 'could not read the restored Drizzle migration journal'
applied=$(wc -l <"$tmp/applied")
expected=$(wc -l <"$tmp/expected")
cmp -s "$tmp/expected" "$tmp/applied" ||
  fail "migration journal mismatch ($applied restored, $expected expected); check the SHA at backup time"
printf 'Migration journal matches (%s timestamps and SQL hashes).\n' "$applied"
