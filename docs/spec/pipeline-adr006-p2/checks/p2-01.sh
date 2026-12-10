#!/usr/bin/env bash
# P2-01 Edge contract and decision log. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P2-01 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file "$P2/decisions.md" 3000
need_file "$P2/edge-routes.json" 300
assert decisions
assert routes-table
finish P2-01
