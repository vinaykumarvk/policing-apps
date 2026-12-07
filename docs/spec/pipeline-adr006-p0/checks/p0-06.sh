#!/usr/bin/env bash
# P0-06 ADR acceptance + decision record. Independent oracle (run by the driver); re-runs P0-01..P0-05.
source "$(dirname "$0")/_lib.sh"
echo "== P0-06 exit-criteria =="
oracle_guard
need_file "$P0/decision-record.md" 1200
need_file "$P0/manifest.json" 200
assert p0-06
for p in p0-01 p0-02 p0-03 p0-04 p0-05; do
  if bash "$PIPE/checks/$p.sh" >/dev/null 2>&1; then grn "aggregate: $p still GREEN"; else red "aggregate: $p now RED"; fi
done
finish P0-06
