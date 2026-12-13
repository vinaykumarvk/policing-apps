#!/usr/bin/env bash
# Agent-callable: run a command with a throwaway Postgres (postgres:16-alpine), Kafka and Jaeger.
#   bash testdb.sh <command...>   exports TEST_PG_BASE_URL=postgres://postgres:<pw>@127.0.0.1:<port> (superuser; create your
#                                 own databases), KAFKA_BROKERS, JAEGER_URL, OTLP_HTTP_URL. Everything is removed afterwards.
source "$(dirname "$0")/_lib.sh"
[ $# -ge 1 ] || { echo "usage: testdb.sh <command...>"; exit 2; }
docker_ok >/dev/null && pg_up >/dev/null && kafka_up >/dev/null && jaeger_up >/dev/null || { echo "testdb: docker/postgres/kafka/jaeger unavailable"; exit 1; }
TEST_PG_BASE_URL="$PG_BASE" "$@"
