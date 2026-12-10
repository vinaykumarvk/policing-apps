#!/usr/bin/env bash
# P4-01 Event chassis in api-core (D-P4-1): envelope, outbox, relay, kafka/pubsub/memory transports, consumer base,
# Pub/Sub push. Oracle: _events_probe.mjs chassis against throwaway Postgres + Kafka + Pub/Sub emulator, api-core suite.
source "$(dirname "$0")/_lib.sh"
echo "== P4-01 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
for d in kafkajs @google-cloud/pubsub google-auth-library; do
  jq -e --arg d "$d" '.dependencies[$d]' packages/api-core/package.json >/dev/null && grn "api-core depends on $d" || red "api-core package.json lacks dependency $d"; done
no_outbox_copies
test_has "api-core tests exercise a real Kafka broker" 'KAFKA_BROKERS' packages/api-core/src
test_has "api-core tests exercise the Pub/Sub emulator" 'PUBSUB_EMULATOR_HOST' packages/api-core/src
docker_ok || finish P4-01
pg_up && kafka_up && pubsub_up || finish P4-01
psql_c -d postgres -c "CREATE DATABASE events_probe" >/dev/null || red "createdb events_probe"
PG_URL="$PG_BASE/events_probe" node "$PIPE/checks/_events_probe.mjs" chassis || fail=1
( export DATABASE_SSL=false; ws_green packages/api-core ) || fail=1
if grep -qiE '(kafka|pubsub|emulator).*skipped|skipped.*(kafka|pubsub)' "$TMPD/out" 2>/dev/null; then red "api-core broker tests reported as skipped"; fi
# Dependants still typecheck against the new api-core.
for w in apps/dopams-api apps/forensic-api apps/social-media-api apps/kavach-api apps/platform-api packages/ai-signoff; do run "$w typecheck" npm --workspace "$w" run -s typecheck; done
finish P4-01
