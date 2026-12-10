#!/usr/bin/env bash
# Agent-callable helper: run one domain API's vitest suite against a fresh migrated + seeded throwaway Postgres.
#   bash docs/spec/pipeline-adr006-p2/checks/testdb.sh <dopams|forensic|social-media> [vitest filter...]
source "$(dirname "$0")/_lib.sh"
a="${1:?app}"; shift
case "$a" in dopams|forensic|social-media) ;; *) echo "usage: testdb.sh <dopams|forensic|social-media> [filter]"; exit 2;; esac
pg_up || exit 1
v="$(url_var "$a")"; db="${a//-/_}"
migrate_app "$a" "$db"; [ $fail -eq 0 ] || { cat "$TMPD/out"; exit 1; }
run "seed $a" env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s seed
[ $fail -eq 0 ] || { cat "$TMPD/out"; exit 1; }
env DATABASE_SSL=false "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s test -- "$@"
