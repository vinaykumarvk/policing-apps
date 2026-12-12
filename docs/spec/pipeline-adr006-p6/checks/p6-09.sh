#!/usr/bin/env bash
# P6-09 Exit (D-P6-9): IQW and Knowledge behind the one-URL edge; journey (one sign-in -> /iqw/ and /knowledge/, a
# station officer scoped in both, audit events with the journey's correlation id); the P2-P5 journeys still green on the
# same stack; runbooks, exit report, ADR row 6; every earlier Phase 6 oracle re-run (kit green against both apps).
source "$(dirname "$0")/_lib.sh"
echo "== P6-09 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
P5C=docs/spec/pipeline-adr006-p5/checks
RI="$P6/deploy-runbook-iqw.md"; RK="$P6/deploy-runbook-knowledge.md"; X="$P6/exit-report.md"
need_file "$RI" 3000; need_file "$RK" 3000; need_file "$X" 3000
for R in "$RI" "$RK"; do
  grep -q -- "--set-env-vars\|--set-secrets" "$R" && red "$R uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "$(basename "$R") uses no --set-env-vars/--set-secrets"
  for k in "--dry-run\|dry run" "--apply" "unmatched_users" "--update-env-vars" "update-traffic" "rollback\|Rollback" "--project policing-apps" "asia-southeast1" "PLATFORM_TOKEN_JWKS_URL" "audit.event.v1" "gcloud pubsub" "announce"; do
    grep -qi -- "$k" "$R" && grn "$(basename "$R") covers $k" || red "$(basename "$R") lacks $k"
  done
done
for k in "IQW_UI_HOST" "IQW_API_HOST" "police-complaints" "import-iqw-users" "iqw-station-nodes" "unmapped" "KIS_DATABASE_URL" "HRMS"; do grep -q -- "$k" "$RI" && grn "iqw runbook covers $k" || red "iqw runbook lacks $k"; done
for k in "KNOWLEDGE_UI_HOST" "KNOWLEDGE_API_HOST" "police-cases-kb" "police-cases-kb-api" "police-cases-kb-worker" "import-kb-users" "corpus_class" "puda-kbase"; do grep -q -- "$k" "$RK" && grn "knowledge runbook covers $k" || red "knowledge runbook lacks $k"; done
for k in "P6-01" "P6-02" "P6-03" "P6-04" "P6-05" "P6-06" "P6-07" "P6-08" "OD-1" "OD-2" "OD-3" "OD-4" "CF-TOKEN" "CF-NO-LOCAL-LOGIN" "CF-SCOPE" "CF-HEALTH" "CF-TRACE" "CF-EVENT-ENVELOPE" "CF-AUDIT" "CF-NO-CROSS-DB" \
         "R-P6-1" "R-P6-2" "R-P6-3" "R-P6-4" "R-P6-5" "R-P6-6" "scope-exempt" "latency" "OTLP"; do
  grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"
done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 6 \|' "$ADR" | grep -q "adr006-p6/exit-report.md" && grn "ADR phase 6 row links the exit report" || red "ADR phase 6 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"
for s in iqw knowledge-api knowledge-web knowledge-worker pubsub; do grep -qE "^  $s:" deploy/docker-compose/one-url.yml && grn "one-url.yml has service $s" || red "one-url.yml lacks service $s"; done
grep -q 'IQW_REPO' deploy/docker-compose/one-url.yml && grep -q 'KB_REPO' deploy/docker-compose/one-url.yml && grn "stack builds IQW and Knowledge from IQW_REPO / KB_REPO" || red "one-url.yml does not build from IQW_REPO and KB_REPO"

docker_ok || finish P6-09
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
COMPOSE="docker compose -p policing-one-url -f deploy/docker-compose/one-url.yml"
export IQW_REPO KB_REPO ONE_URL_USER="oneurl.officer" ONE_URL_STATION_USER="oneurl.sho"
export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
teardown(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true; }
trap 'teardown; cleanup' EXIT
teardown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 3600} bash "$UP" >"$TMPD/up.log" 2>"$TMPD/up.err" </dev/null; then
  EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
  KB="$(grep -E '^KAFKA_BROKERS=127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^KAFKA_BROKERS=//')"
  PSH="$(grep -E '^PUBSUB_EMULATOR_HOST=127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^PUBSUB_EMULATOR_HOST=//')"
  PSP="$(grep -E '^PUBSUB_PROJECT_ID=[a-z][a-z0-9-]+$' "$TMPD/up.log" | tail -1 | sed 's/^PUBSUB_PROJECT_ID=//')"
  [ -n "$EDGE_URL" ] && grn "one-URL stack up, EDGE_URL=$EDGE_URL" || red "up script did not print EDGE_URL=<origin> last"
  [ -n "$PSH" ] && [ -n "$PSP" ] && grn "up script printed PUBSUB_EMULATOR_HOST and PUBSUB_PROJECT_ID" || red "up script did not print PUBSUB_EMULATOR_HOST=127.0.0.1:<port> and PUBSUB_PROJECT_ID=<id>"
else red "one-url-up.sh failed"; tail -30 "$TMPD/up.err" | sed 's/^/       /'; EDGE_URL=""; fi
if [ -n "$EDGE_URL" ]; then
  for s in iqw knowledge-api knowledge-web knowledge-worker pubsub platform-api read-side-api; do
    st="$($COMPOSE ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk -v s="$s" '$1==s{print $2" "$3}')"
    [[ "$st" == running* && "$st" != *unhealthy* ]] && grn "stack service $s running ($st)" || red "stack service $s not running/healthy ($st)"
  done
  EDGE_URL="$EDGE_URL" PUBSUB_EMULATOR_HOST="$PSH" PUBSUB_PROJECT_ID="$PSP" IQW_MANIFEST="$IQW_REPO/platform-conformance.yaml" KB_MANIFEST="$KB_REPO/platform-conformance.yaml" \
    NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_journey6.mjs" || fail=1
  # Earlier phases' journeys on the same stack (P2/P3 sign-in and launches, Playwright, P4 events, P5 entity journey).
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$P5C/_journey_probe.mjs" >"$TMPD/j.log" 2>&1 && grn "P2/P3 journey still green" || { red "P2/P3 journey RED"; grep RED "$TMPD/j.log" | head -5 | sed 's/^/       /'; }
  if (cd e2e && EDGE_URL="$EDGE_URL" npx playwright test -c playwright.one-url.config.ts --reporter=line) >"$TMPD/pw.log" 2>&1; then grn "Playwright one-URL journey green"
  else red "Playwright one-URL journey failed"; tail -20 "$TMPD/pw.log" | sed 's/^/       /'; fi
  if [ -n "$KB" ]; then
    PSQL="$COMPOSE exec -T postgres psql -U postgres -h 127.0.0.1"
    KAFKA_BROKERS="$KB" PSQL_CMD="$PSQL" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 3" node "$P5C/_events_probe.mjs" journey >"$TMPD/e.log" 2>&1 && grn "P4 event journey still green" || { red "P4 event journey RED"; grep RED "$TMPD/e.log" | head -5 | sed 's/^/       /'; }
    EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 KAFKA_BROKERS="$KB" PSQL_CMD="$PSQL" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 2" \
      node "$P5C/_entity_probe.mjs" journey >"$TMPD/en.log" 2>&1 && grn "P5 entity journey still green" || { red "P5 entity journey RED"; grep RED "$TMPD/en.log" | head -5 | sed 's/^/       /'; }
  else red "up script did not print KAFKA_BROKERS (P4/P5 journeys not run)"; fi
  for c in $($COMPOSE ps --format '{{.Name}}' 2>/dev/null); do
    docker logs "$c" 2>&1 | grep -qE 'postgres://[^ :/]+:[^ @]{3,}@' && red "$c logs contain a database URL with credentials" || true
  done; grn "stack logs checked for database URLs"
fi
teardown
left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
[ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"

# Aggregate: every earlier Phase 6 oracle again (one retry; retries printed for the exit report).
for p in 01 02 03 04 05 06 07 08; do
  if bash "$PIPE/checks/p6-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p6-$p still GREEN"
  elif bash "$PIPE/checks/p6-$p.sh" >"$TMPD/agg2" 2>&1 </dev/null; then grn "aggregate: p6-$p GREEN on retry (first run RED: $(grep RED "$TMPD/agg" | head -2 | tr '\n' ' '))"
  else red "aggregate: p6-$p RED"; grep RED "$TMPD/agg2" | head -5 | sed 's/^/       /'; fi
done
finish P6-09
