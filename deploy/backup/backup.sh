#!/bin/sh
# The `backup` service of docker-compose.yml: every day at BACKUP_AT (03:00 UTC by default), or every
# BACKUP_INTERVAL_HOURS hours from then, a pg_dump of the database to an S3-compatible bucket,
# deleting dumps older than BACKUP_RETENTION_DAYS (14 by default). With BACKUP_AGE_RECIPIENT set, an
# age public key, the dump is encrypted to it before it leaves the server, and the bucket alone is not
# enough to read it. Settings and the restore: https://agentes.chat/docs/install-on-a-server#backups
#   backup.sh             the schedule (what the service runs)
#   backup.sh now         one dump, right away
#   backup.sh list        the dumps in the bucket
#   backup.sh fetch NAME  one dump, to stdout
set -eu

if [ -z "${S3_BACKUP_BUCKET:-}" ]; then
  echo "backup: off, S3_BACKUP_BUCKET is not set (https://agentes.chat/docs/install-on-a-server#backups)" >&2
  # The service idles instead of exiting, which restart: unless-stopped would turn into a loop.
  [ "$#" -gt 0 ] || exec sleep infinity
  exit 1
fi

# rclone set up from the environment alone: no config file, and no secret on a command line.
export RCLONE_CONFIG=/dev/null
export RCLONE_S3_PROVIDER="${S3_PROVIDER:-Cloudflare}"
export RCLONE_S3_ENDPOINT="${S3_ENDPOINT:-}"
export RCLONE_S3_REGION="${S3_REGION:-auto}"
export RCLONE_S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-}"
export RCLONE_S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-}"
# A key limited to one bucket can't list or create buckets.
export RCLONE_S3_NO_CHECK_BUCKET=true
bucket=":s3:${S3_BACKUP_BUCKET}"

# This service's dumps only, at the top of the bucket: anything else there is left alone. Both names
# count, encrypted (.dump.age) or not, so a bucket that switches encryption keeps its retention.
dumps() {
  rclone "$@" --max-depth 1 --include 'agentes-*.dump' --include 'agentes-*.dump.age' "$bucket"
}

case "${1:-}" in
  now)
    stamp=$(date -u +%Y%m%d-%H%M%S)
    dump=/tmp/agentes.dump
    name="agentes-${stamp}.dump"
    if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
      name="${name}.age"
    fi
    echo "backup: dumping the database to ${name}"
    pg_dump --format=custom --no-unlogged-table-data --file="$dump" "$DATABASE_URL"
    if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
      # Only the public key sits on this server: the dump is readable where the private key is, not here.
      age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" <"$dump" >"${dump}.age"
      rm "$dump"
      dump="${dump}.age"
    fi
    # rclone fails unless the uploaded object's size and checksum match the file. Over 200 MiB the dump goes
    # up in parts, each one write request, which stores bill or count against a free allowance: 32 MiB
    # parts make about six times fewer than rclone's 5 MiB.
    rclone copyto --s3-chunk-size "${BACKUP_PART_SIZE:-32M}" "$dump" "${bucket}/${name}"
    rm "$dump"
    dumps delete --min-age "${BACKUP_RETENTION_DAYS:-14}d"
    echo "backup: ${name} uploaded"
    ;;
  list)
    dumps lsl
    ;;
  fetch)
    exec rclone cat "${bucket}/${2:?usage: backup.sh fetch NAME}"
    ;;
  "")
    hours=${BACKUP_INTERVAL_HOURS:-24}
    case $hours in
      *[!0-9]* | 0*)
        echo "backup: BACKUP_INTERVAL_HOURS=${hours} is not a whole number of hours, so one dump a day" >&2
        hours=24
        ;;
    esac
    at=${BACKUP_AT:-03:00}
    case $at in
      [01][0-9]:[0-5][0-9] | 2[0-3]:[0-5][0-9]) ;;
      *)
        echo "backup: BACKUP_AT=${at} is not a UTC time of day as HH:MM, so 03:00" >&2
        at=03:00
        ;;
    esac
    # Without their leading zero, so the shell doesn't read 08 or 09 as octal.
    at_hour=${at%:*}
    at_minute=${at#*:}
    start=$(((${at_hour#0} * 60 + ${at_minute#0}) * 60))
    # A dump at start, unless the last one is younger than the interval plus 2 hours: each restart or
    # upgrade would take another, and a migration waits for a dump to finish. A listing that fails
    # counts as none.
    if [ -z "$(dumps lsf --files-only --max-age "$((hours + 2))h" || true)" ]; then
      "$0" now || echo "backup: failed, next try at the next scheduled dump" >&2
    fi
    period=$((hours * 3600))
    while :; do
      now=$(date -u +%s)
      # At BACKUP_AT and every period from then. In the background, so a stop signal ends the wait at
      # once instead of after the sleep.
      sleep $((period - (now - start) % period)) &
      wait $!
      "$0" now || echo "backup: failed, next try at the next scheduled dump" >&2
    done
    ;;
  *)
    echo "usage: backup.sh [now | list | fetch NAME]" >&2
    exit 2
    ;;
esac
