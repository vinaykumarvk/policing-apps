#!/usr/bin/env bash
# P3-04 Migration chassis (D-P3-4): no migrate-runner / scripts/migrate copies; every API migrates through api-core;
# schema, ledger and row counts identical to the pre-Phase-3 runners, via npm scripts AND inside the built images.
source "$(dirname "$0")/_lib.sh"
echo "== P3-04 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_chassis.mjs" copies migrate || fail=1
node "$PIPE/checks/_chassis.mjs" migrate || fail=1
pkg_build
bash "$PIPE/checks/schema.sh" verify || fail=1
bash "$PIPE/checks/schema.sh" image || fail=1
ws_green packages/api-core apps/platform-api
api_green dopams forensic social-media kavach
finish P3-04
