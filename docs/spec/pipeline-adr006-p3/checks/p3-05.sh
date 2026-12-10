#!/usr/bin/env bash
# P3-05 AI sign-off client from the chassis (D-P3-6): no ai-signoff-registry.ts; shared helpers and audit/route wiring in
# @puda/ai-signoff; no cloned sign-off plumbing across the domain APIs.
source "$(dirname "$0")/_lib.sh"
echo "== P3-05 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_chassis.mjs" copies signoff || fail=1
node "$PIPE/checks/_chassis.mjs" signoff || fail=1
pkg_build
run "packages/ai-signoff build" npm --workspace packages/ai-signoff run -s build
# The ai-signoff suite runs against the three migrated + seeded domain test databases (its test-global-setup contract).
signoff_green(){ local a db v envs=()
  pg_up || return 1
  for a in dopams forensic social-media; do db="${a//-/_}"; v="$(url_var "$a")"
    migrate_app "$a" "$db" || return 1
    run "seed $a" env DATABASE_SSL=false NODE_ENV=test "$v=$PG_BASE/$db" npm --workspace "apps/$a-api" run -s seed
    envs+=("$v=$PG_BASE/$db"); done
  ( export DATABASE_SSL=false "${envs[@]}"; ws_green packages/ai-signoff ) || fail=1
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1; PG_CONTAINER=""
}
signoff_green
api_green dopams forensic social-media kavach
finish P3-05
