#!/usr/bin/env bash
# P0-04 Conformance contract + baseline report. Independent oracle (run by the driver).
source "$(dirname "$0")/_lib.sh"
echo "== P0-04 exit-criteria =="
oracle_guard
need_file "$CAT/conformance.json" 1500
need_file "$CAT/schemas/conformance.schema.json" 400
need_file scripts/check-platform-conformance.mjs 1500
need_file "$P0/conformance-baseline.json" 500
need_file scripts/__tests__/check-platform-conformance.test.mjs 800
reproducible "conformance --baseline" "$P0/conformance-baseline.json" node scripts/check-platform-conformance.mjs --baseline
run "report mode exits 0 despite known gaps" node scripts/check-platform-conformance.mjs
assert p0-04
run "node --test check-platform-conformance" node --test scripts/__tests__/check-platform-conformance.test.mjs
pkg_green
finish P0-04
