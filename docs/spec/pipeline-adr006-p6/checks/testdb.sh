#!/usr/bin/env bash
# Agent-callable: run a command with a throwaway Postgres (postgres:16-alpine) and Pub/Sub emulator.
#   bash testdb.sh <command...>     exports TEST_PG_BASE_URL=postgres://postgres:<pw>@127.0.0.1:<port> (superuser; create your
#                                   own databases), PUBSUB_EMULATOR_HOST, PUBSUB_PROJECT_ID. Everything is removed afterwards.
source "$(dirname "$0")/_lib.sh"
[ $# -ge 1 ] || { echo "usage: testdb.sh <command...>"; exit 2; }
docker_ok >/dev/null && pg_up >/dev/null && pubsub_up >/dev/null || { echo "testdb: docker/postgres/emulator unavailable"; exit 1; }
TEST_PG_BASE_URL="$PG_BASE" "$@"
