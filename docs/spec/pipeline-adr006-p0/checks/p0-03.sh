#!/usr/bin/env bash
# P0-03 Event catalogue, envelope, topic schemas. Independent oracle (run by the driver).
source "$(dirname "$0")/_lib.sh"
echo "== P0-03 exit-criteria =="
oracle_guard
need_file "$CAT/events.json" 1500
need_file "$CAT/schemas/events.schema.json" 500
need_file "$CAT/schemas/platform.event-envelope.v1.json" 500
need_file packages/api-integrations/src/__tests__/platform-catalogue.events.test.ts 800
git diff --quiet "$BASE" -- packages/api-integrations/src/connectors 2>/dev/null && grn "connectors/ untouched (legacy FIR schema unchanged)" || red "connectors/ modified"
assert p0-03
pkg_green
finish P0-03
