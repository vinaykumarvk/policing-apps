#!/usr/bin/env bash
# Agent-callable helper: run one API's vitest suite against a fresh migrated (+ seeded) throwaway Postgres, with a
# throwaway Kafka (KAFKA_BROKERS) and Pub/Sub emulator (PUBSUB_EMULATOR_HOST, PUBSUB_PROJECT_ID) exported.
#   bash docs/spec/pipeline-adr006-p5/checks/testdb.sh <dopams|forensic|social-media|case-fir|entity-registry|read-side> [vitest filter...]
source "$(dirname "$0")/_lib.sh"
a="${1:?app}"; shift
case "$a" in dopams|forensic|social-media|case-fir|entity-registry|read-side) ;; *) echo "usage: testdb.sh <dopams|forensic|social-media|case-fir|entity-registry|read-side> [filter]"; exit 2;; esac
pg_up || exit 1; kafka_up || exit 1; pubsub_up || exit 1
v="$(url_var "$a")"; db="${a//-/_}"
migrate_app "$a" "$db"; [ $fail -eq 0 ] || { cat "$TMPD/out"; exit 1; }
if ! no_seed "$a"; then
  run "seed $a" env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s seed
  [ $fail -eq 0 ] || { cat "$TMPD/out"; exit 1; }
fi
env DATABASE_SSL=false "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s test -- "$@"
