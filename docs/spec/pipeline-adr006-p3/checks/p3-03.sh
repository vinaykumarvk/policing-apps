#!/usr/bin/env bash
# P3-03 Health and readiness from the chassis; CF-HEALTH becomes a CI gate (D-P3-3, conformance hard_gate_phase 3).
source "$(dirname "$0")/_lib.sh"
echo "== P3-03 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_chassis.mjs" health || fail=1
pkg_build
node "$PIPE/checks/_chassis_probe.mjs" health || fail=1
need_file packages/api-core/src/routes/health-routes.ts 200
run "conformance CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-HEALTH enforced (5 in-repo services)" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-HEALTH --services dopams,forensic,social-media,kavach,identity-postings
run "conformance + catalogue script tests (node --test)" node --test scripts/__tests__/check-platform-conformance.test.mjs scripts/__tests__/check-platform-catalogue.test.mjs
grep -q "check-platform-conformance.test.mjs" .github/workflows/ci.yml && grn "ci.yml still runs the conformance script tests" || red "ci.yml no longer runs the conformance script tests"
ws_green packages/api-core
api_green dopams forensic social-media kavach
finish P3-03
