#!/bin/sh
# EducUp's deploy of one commit of next (FORK.md, .github/workflows/fork-deploy.yml), on the server in
# /opt/agentes. Installed as /usr/local/bin/agentes-deploy (root, 0755) and reached only through the deploy
# key's forced command in ~ubuntu/.ssh/authorized_keys:
#   command="sudo /usr/local/bin/agentes-deploy \"$SSH_ORIGINAL_COMMAND\"",restrict ssh-ed25519 AAAA… fork-deploy
#
# For that commit it: takes a backup, points .env at its images (ghcr.io/educup/agentes{,-backup}:sha-<commit>)
# and SOURCE_URL at its source, swaps in its docker-compose.yml, brings the services up (migrations run on boot)
# and waits for /api/health. When the app doesn't answer, it puts back the previous .env and compose files and
# brings those up again. The last ten deploys' files stay in .deploys/.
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

docker compose up -d --remove-orphans
if healthy; then
  say "live: $app"
  ls -1d .deploys/*/ | head -n -10 | xargs -r rm -rf
  docker image prune -f >/dev/null
  exit 0
fi

say "the app didn't answer in 5 minutes: rolling back to $saved" >&2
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
