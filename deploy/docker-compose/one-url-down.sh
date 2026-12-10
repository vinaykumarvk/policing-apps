#!/usr/bin/env bash
# Tear down the one-URL local stack (ADR-006 P2-06): removes every container, network and volume of compose project
# policing-one-url (deploy/docker-compose/one-url.yml). Images stay in the local build cache for the next run.
# Safe to run when nothing is up.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
PROJECT="policing-one-url"
docker compose -p "$PROJECT" -f deploy/docker-compose/one-url.yml down --volumes --remove-orphans --timeout 10 >&2
status=$?
# anything the project still owns (e.g. a container from an interrupted run)
left="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
if [ -n "$left" ]; then
  docker rm -f $left >/dev/null 2>&1 || status=1
fi
vols="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")"
if [ -n "$vols" ]; then
  docker volume rm -f $vols >/dev/null 2>&1 || status=1
fi
nets="$(docker network ls -q --filter "label=com.docker.compose.project=$PROJECT")"
if [ -n "$nets" ]; then
  docker network rm $nets >/dev/null 2>&1 || status=1
fi
echo "one-url-down: project $PROJECT removed" >&2
exit $status
