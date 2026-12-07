#!/usr/bin/env bash
# P0-01 Current-state inventory. Independent oracle (run by the driver).
source "$(dirname "$0")/_lib.sh"
echo "== P0-01 exit-criteria =="
oracle_guard
need_file scripts/adr006-inventory.mjs 1500
need_file "$P0/inventory.schema.json" 500
need_file "$P0/inventory.json" 1500
need_file scripts/__tests__/adr006-inventory.test.mjs 800
reproducible "inventory generator" "$P0/inventory.json" node scripts/adr006-inventory.mjs
assert p0-01
run "node --test adr006-inventory" node --test scripts/__tests__/adr006-inventory.test.mjs
finish P0-01
