#!/usr/bin/env bash
# P1-10 Phase 1 exit check and ADR record. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-10 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file "$P1/exit-report.md" 2000
assert routes
run "conformance enforce CF-TOKEN,CF-NO-LOCAL-LOGIN on the four domains" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 1 \|' "$ADR" | grep -q "exit-report.md" && grn "ADR phase 1 row links the exit report" || red "ADR phase 1 row has no exit-report link"
grep -E '^\| 6 \|' "$ADR" | grep -qi "access-token\|access token" && grn "ADR phase 6 row notes IQW/Knowledge adopt the access-token contract" || red "ADR phase 6 row not updated"
grep -q "Accepted" "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
for k in "300" "PLATFORM_COOKIE_DOMAIN\|parent-domain\|parent domain" "TOKEN_EXPIRED\|logout"; do grep -qi "$k" "$P1/exit-report.md" && grn "exit report covers: $k" || red "exit report lacks: $k"; done
for l in $(grep -oE '\]\([^)#]+\)' "$ADR" | sed 's/^](//; s/)$//' | grep -v '^http'); do [ -e "docs/adr/$l" ] && grn "ADR link resolves: $l" || red "ADR link broken: $l"; done
[ -z "$(git diff --name-only "$BASE" -- "$ADR" | head -1)" ] || { added="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$added" -le 4 ] && grn "ADR edit limited to status notes ($added lines removed)" || red "ADR rewritten beyond status notes ($added lines removed)"; }
for p in 01 02 03 04 05 06 07 08; do
  if bash "$PIPE/checks/p1-$p.sh" >"$TMPD/agg" 2>&1; then grn "aggregate: p1-$p still GREEN"; else red "aggregate: p1-$p RED"; grep RED "$TMPD/agg" | head -5 | sed 's/^/       /'; fi
done
if bash "$PIPE/checks/p1-09.sh" >"$TMPD/agg" 2>&1; then grn "aggregate: p1-09 still GREEN"; else red "aggregate: p1-09 RED"; grep RED "$TMPD/agg" | head -5 | sed 's/^/       /'; fi
finish P1-10
