#!/bin/sh
# EducUp's deploy of one commit of next (FORK.md, .github/workflows/fork-deploy.yml), on the server in
# /opt/agentes. Installed as /usr/local/bin/agentes-deploy (root, 0755) and reached only through the deploy
# key's forced command in ~ubuntu/.ssh/authorized_keys:
#   command="sudo /usr/local/bin/agentes-deploy \"$SSH_ORIGINAL_COMMAND\"",restrict ssh-ed25519 AAAA… fork-deploy
#
# For that commit it: takes a backup, points .env at its images (ghcr.io/educup/agentes{,-backup}:sha-<commit>)
# and SOURCE_URL at its source, swaps in its docker-compose.yml, brings the services up (migrations run on boot)
# and waits for /api/health. When the app doesn't answer, it puts back the previous .env and compose files and
# brings those up again. A version without external agents never runs them: they are put on hold before it starts. The last ten deploys' files stay in .deploys/.
set -eu

sha=${1:-}
case $sha in
  *[!0-9a-f]* | "")
    echo "usage: agentes-deploy <full commit SHA of next>" >&2
    exit 2
    ;;
esac
if [ ${#sha} -ne 40 ]; then
  echo "agentes-deploy: a full 40-character commit SHA, got ${#sha} characters" >&2
  exit 2
fi

dir=${AGENTES_DIR:-/opt/agentes}
cd "$dir"
exec 9>/run/agentes-deploy.lock
flock -n 9 || {
  echo "agentes-deploy: another deploy is running" >&2
  exit 1
}

app=ghcr.io/educup/agentes:sha-$sha
backup=ghcr.io/educup/agentes-backup:sha-$sha
stamp=$(date -u +%Y%m%dT%H%M%SZ)
saved=.deploys/$stamp
mkdir -p "$saved"
chmod 700 .deploys
cp -p .env docker-compose.yml "$saved/"
[ -f docker-compose.override.yml ] && cp -p docker-compose.override.yml "$saved/"

say() { echo "agentes-deploy: $*"; }

say "deploying $sha"
curl -fsSL "https://raw.githubusercontent.com/educup/agentes-chat/$sha/docker-compose.yml" -o "$saved/compose.new"
docker pull -q "$app" >/dev/null
docker pull -q "$backup" >/dev/null

if grep -Eq '^COMPOSE_PROFILES=.*backup' .env; then
  say "backup before the upgrade"
  docker compose run --rm -T backup now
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

if has_external_agents "$app"; then
  new_knows_external=1
else
  new_knows_external=0
  say "this version predates external agents: holding them first"
  hold_external_agents
fi
docker compose up -d --remove-orphans
if healthy; then
  if [ "$new_knows_external" = 1 ]; then
    release_external_agents
  fi
  say "live: $app"
  ls -1d .deploys/*/ | head -n -10 | xargs -r rm -rf
  docker image prune -f >/dev/null
  exit 0
fi

say "the app didn't answer in 5 minutes: rolling back to $saved" >&2
previous=$(sed -n 's/^AGENTES_IMAGE=//p' "$saved/.env")
if [ -z "$previous" ] || ! has_external_agents "$previous"; then
  say "the previous version predates external agents: holding them first" >&2
  hold_external_agents
fi
cp -p "$saved/.env" .env
cp -p "$saved/docker-compose.yml" docker-compose.yml
[ -f "$saved/docker-compose.override.yml" ] && cp -p "$saved/docker-compose.override.yml" .
docker compose up -d --remove-orphans
if healthy; then
  say "rolled back; the previous version answers again" >&2
else
  say "rolled back, but the app still doesn't answer: check docker compose logs agentes" >&2
fi
exit 1
