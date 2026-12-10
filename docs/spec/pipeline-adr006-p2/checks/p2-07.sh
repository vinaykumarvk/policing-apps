#!/usr/bin/env bash
# P2-07 Cutover runbook, exit check and ADR record. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P2-07 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
R="$P2/deploy-runbook.md"; X="$P2/exit-report.md"
need_file "$R" 3000; need_file "$X" 2000
grep -q -- "--set-env-vars\|--set-secrets" "$R" && red "runbook uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "runbook uses no --set-env-vars/--set-secrets"
for k in DOPAMS_UI_HOST SOCIAL_MEDIA_API_HOST KAVACH_API_HOST EDGE_CLIENT_IP_FROM=xff-last PLATFORM_EDGE_ORIGIN "--remove-env-vars API_UPSTREAM" "PLATFORM_COOKIE_DOMAIN" PLATFORM_LAUNCH_TARGETS "/kavach/api/" "rollback\|Rollback" "--project policing-apps" "asia-southeast1"; do
  grep -q -- "$k" "$R" && grn "runbook covers $k" || red "runbook lacks $k"
done
# order: edge (platform-web) before the UIs before platform-api
pw="$(grep -n "platform-web" "$R" | head -1 | cut -d: -f1)"; ui="$(grep -n "dopams-ui" "$R" | head -1 | cut -d: -f1)"; pa="$(grep -n "remove-env-vars PLATFORM_COOKIE_DOMAIN" "$R" | head -1 | cut -d: -f1)"
[ -n "$pw" ] && [ -n "$ui" ] && [ -n "$pa" ] && [ "$pw" -lt "$ui" ] && [ "$ui" -lt "$pa" ] && grn "runbook order: edge, UIs, platform-api" || red "runbook order is not edge -> UIs -> platform-api ($pw/$ui/$pa)"
for k in "second sign-in\|sign in once\|one sign-in" "IQW" "Knowledge" "rate"; do grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"; done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 2 \|' "$ADR" | grep -q "adr006-p2/exit-report.md" && grn "ADR phase 2 row links the exit report" || red "ADR phase 2 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
for l in $(grep -oE '\]\([^)#]+\)' "$ADR" | sed 's/^](//; s/)$//' | grep -v '^http'); do [ -e "docs/adr/$l" ] && grn "ADR link resolves: $l" || red "ADR link broken: $l"; done
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"
for p in 01 02 03 04 05 06; do
  if bash "$PIPE/checks/p2-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p2-$p still GREEN"; else red "aggregate: p2-$p RED"; grep RED "$TMPD/agg" | head -5 | sed 's/^/       /'; fi
done
finish P2-07
