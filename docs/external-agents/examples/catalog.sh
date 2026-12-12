#!/bin/sh
# Run from docs/external-agents. Default to inspection.
set -eu
: "${CHAT_ORIGIN:?Set the trusted HTTPS origin}" "${CHAT_AGENT_TOKEN:?Set the agent credential}"
case "$CHAT_ORIGIN" in https://*) ;; *) exit 2 ;; esac
case "${1:-read}" in
  read) set -- ;;
  publish) set -- --request PUT --data-binary @examples/manifest.json ;;
  *) exit 2 ;;
esac
curl --silent --show-error --fail-with-body --max-time 15 --proto '=https' \
  -H "Authorization: Bearer $CHAT_AGENT_TOKEN" -H 'Content-Type: application/json' \
  "$@" "$CHAT_ORIGIN/api/external-agents/v1/me/manifest"
