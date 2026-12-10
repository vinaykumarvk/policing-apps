#!/usr/bin/env bash
# P3-06 Exit: the images boot and the one-URL journey still works on the chassis; runbook, exit report, ADR record;
# every earlier oracle re-run. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P3-06 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
R="$P3/deploy-runbook.md"; X="$P3/exit-report.md"
need_file "$R" 2500; need_file "$X" 2500
grep -q -- "--set-env-vars\|--set-secrets" "$R" && red "runbook uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "runbook uses no --set-env-vars/--set-secrets"
for k in dopams-api forensic-api social-media-api kavach-api platform-api "update-traffic" "Processed 0" "rollback\|Rollback" "--project policing-apps" "asia-southeast1" "Phase 2"; do
  grep -q -- "$k" "$R" && grn "runbook covers $k" || red "runbook lacks $k"
done
for k in "logger.ts" "redact.ts" "auth.ts" "migrate-runner.ts" "ai-signoff-registry.ts" "CF-HEALTH" "schema" "app.ts" "legal.routes" "report-pdf-gate"; do
  grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"
done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 3 \|' "$ADR" | grep -q "adr006-p3/exit-report.md" && grn "ADR phase 3 row links the exit report" || red "ADR phase 3 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
for l in $(grep -oE '\]\([^)#]+\)' "$ADR" | sed 's/^](//; s/)$//' | grep -v '^http'); do [ -e "docs/adr/$l" ] || red "ADR link broken: $l"; done; grn "ADR links checked"
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"

# The production images (new CMDs) boot and serve the one-URL journey (ADR-006 phase 2 exit criterion still holds).
docker_ok || finish P3-06
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
export ONE_URL_USER="oneurl.officer"
export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
teardown(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true; }
trap 'teardown; cleanup' EXIT
teardown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 2400} bash "$UP" >"$TMPD/up.log" 2>&1 </dev/null; then
  EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
  [ -n "$EDGE_URL" ] && grn "one-URL stack up on the Phase 3 images, EDGE_URL=$EDGE_URL" || red "up script did not print EDGE_URL=<origin>"
else red "one-url-up.sh failed"; tail -30 "$TMPD/up.log" | sed 's/^/       /'; EDGE_URL=""; fi
if [ -n "$EDGE_URL" ]; then
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_journey_probe.mjs" || fail=1
  if (cd e2e && EDGE_URL="$EDGE_URL" npx playwright test -c playwright.one-url.config.ts --reporter=line) >"$TMPD/pw.log" 2>&1; then
    grn "Playwright one-URL journey green"
  else red "Playwright one-URL journey failed"; tail -30 "$TMPD/pw.log" | sed 's/^/       /'; fi
  for c in $(docker ps --format '{{.Names}}' | grep -E 'one-url.*(dopams|forensic|social|kavach|platform)-api' ); do
    # Capture first: `docker logs | grep -q` under pipefail turns a match into SIGPIPE (141) and so into a false GREEN.
    # The api-core driver keeps the "migrate-runner: " log prefix for platform-api, so match the old files, not the label.
    cmd="$(docker inspect --format '{{json .Config.Cmd}}' "$c" 2>/dev/null || true)"
    lg="$(docker logs "$c" 2>&1 || true)"
    if [[ "$cmd" != *"api-core/"*"migrations/cli.js"* ]]; then red "$c command does not run the api-core migration driver: $cmd"
    elif [[ "$cmd" == *migrate-runner.js* || "$cmd" == *scripts/migrate* ]]; then red "$c command runs a per-app migration runner: $cmd"
    elif grep -qE "migrate-runner\.(js|ts)|scripts/migrate\.(js|ts)" <<<"$lg"; then red "$c log mentions a per-app migration runner file"
    else grn "$c started through the api-core migration driver (no per-app runner)"; fi
  done
fi
teardown
left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
[ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"

# Aggregate: every earlier oracle again. One re-run of an oracle that goes RED (load flakes after the Docker-heavy
# journey were seen in Phase 2); a second RED fails the phase. Retries are printed so the exit report can cite them.
for p in 01 02 03 04 05; do
  if bash "$PIPE/checks/p3-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p3-$p still GREEN"
  elif bash "$PIPE/checks/p3-$p.sh" >"$TMPD/agg2" 2>&1 </dev/null; then grn "aggregate: p3-$p GREEN on retry (first run RED: $(grep RED "$TMPD/agg" | head -2 | tr '\n' ' '))"
  else red "aggregate: p3-$p RED"; grep RED "$TMPD/agg2" | head -5 | sed 's/^/       /'; fi
done
finish P3-06
