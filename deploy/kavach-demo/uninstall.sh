#!/usr/bin/env bash
# uninstall.sh [--purge] — DESTRUCTIVE, OPERATOR ONLY (LLD FR-007 §4; phased plan P19 rollback note).
# Removes the kavach-demo containers AND VOLUMES (all bundle data: kavach-db, kafka, minio, analytics artefacts).
# --purge also removes the locally built images, run/ and secrets/ (a dry-run-2 "fresh install" on the same VM).
# tls/ (operator certificate) is never removed. Asks for confirmation unless KAVACH_UNINSTALL_CONFIRM=yes is exported.
set -euo pipefail
cd "$(dirname "$0")"
PURGE=0
case "${1:-}" in "") ;; --purge) PURGE=1 ;; *) echo "usage: ./uninstall.sh [--purge]" >&2; exit 2 ;; esac
if [ "${KAVACH_UNINSTALL_CONFIRM:-}" != yes ]; then
  printf 'This DELETES every kavach-demo container and volume%s. Type "delete kavach-demo" to continue: ' "$([ $PURGE = 1 ] && echo ', the built images, run/ and secrets/')"
  read -r answer
  [ "$answer" = "delete kavach-demo" ] || { echo "aborted"; exit 1; }
fi
docker compose --profile alt --profile tools down -v --remove-orphans
if [ "$PURGE" = 1 ]; then
  for img in kavach-db:demo kavach-demo/cctns-simulator:local kavach-demo/kavach-api:local kavach-demo/analytics:local \
             kavach-demo/platform-api:local kavach-demo/platform-web:local kavach-demo/kavach-ui:local; do
    docker image rm "$img" 2>/dev/null && echo "removed image $img" || true
  done
  rm -rf run secrets
  echo "removed run/ and secrets/ (tls/ kept)"
fi
echo "kavach-demo uninstalled"
