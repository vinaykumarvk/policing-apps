#!/usr/bin/env bash
# P5-06 Exit (D-P5-6, D-P5-7): one person id across CCTNS (case-fir), DOPAMS and social media on the one-URL stack,
# officer-reviewed; Case360 and Search from events; no raw identifier on the registry / read side; the P2–P4 journeys
# still green; runbook, exit report, ADR record; every earlier Phase 5 oracle re-run.
source "$(dirname "$0")/_lib.sh"
echo "== P5-06 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
R="$P5/deploy-runbook.md"; X="$P5/exit-report.md"
need_file "$R" 4000; need_file "$X" 3000
grep -q -- "--set-env-vars\|--set-secrets" "$R" && red "runbook uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "runbook uses no --set-env-vars/--set-secrets"
for k in "entity.observed.v1" "entity.observed.v1.dlq" "entity-fingerprint-key" "ENTITY_FINGERPRINT_KEY" "ENTITY_FINGERPRINT_KEY_ID" "--update-secrets" "entity-registry-api" "read-side-api" \
         "entity_registry" "read_side" "gcloud pubsub topics create" "gcloud pubsub subscriptions create" "--push-endpoint" "--dead-letter-topic" "/internal/pubsub/entity.observed.v1" \
         "gcloud scheduler jobs create http" "/internal/outbox/sweep" "INTERNAL_OIDC_ALLOWED_EMAILS" "PLATFORM_TOKEN_JWKS_URL" "cctns.person.identifiers.read" "emit-entity-observations" \
         "ENTITY_REGISTRY_API_HOST" "READ_MODELS_API_HOST" "--project policing-apps" "asia-southeast1" "seek" "rollback\|Rollback" "update-traffic"; do
  grep -q -- "$k" "$R" && grn "runbook covers $k" || red "runbook lacks $k"
done
for k in "P5-01" "P5-02" "P5-03" "P5-04" "P5-05" "OD-1" "OD-2" "entity.observed.v1" "fingerprint" "candidate" "revert" "Case360" "Search" "CF-TOKEN" "CF-SCOPE" "R-P5-1" "R-P5-2" "case-projection"; do
  grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"
done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 5 \|' "$ADR" | grep -q "adr006-p5/exit-report.md" && grn "ADR phase 5 row links the exit report" || red "ADR phase 5 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
for l in $(grep -oE '\]\([^)#]+\)' "$ADR" | sed 's/^](//; s/)$//' | grep -v '^http'); do [ -e "docs/adr/$l" ] || red "ADR link broken: $l"; done; grn "ADR links checked"
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"
node "$PIPE/checks/_urlenv.mjs" || fail=1
for s in entity-registry-api read-side-api; do grep -qE "^  $s:" deploy/docker-compose/one-url.yml && grn "one-url.yml has service $s" || red "one-url.yml lacks service $s"; done
for d in entity_registry read_side; do grep -q "CREATE DATABASE $d" deploy/docker-compose/one-url-db-init.sql && grn "stack creates database $d" || red "one-url-db-init.sql does not create $d"; done
grep -q 'ENTITY_FINGERPRINT_KEY' deploy/docker-compose/one-url-up.sh && grn "up script provides the fingerprint key" || red "one-url-up.sh does not provide ENTITY_FINGERPRINT_KEY"

docker_ok || finish P5-06
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
COMPOSE="docker compose -p policing-one-url -f deploy/docker-compose/one-url.yml"
export ONE_URL_USER="oneurl.officer"
export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
teardown(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true; }
trap 'teardown; cleanup' EXIT
teardown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 3600} bash "$UP" >"$TMPD/up.log" 2>"$TMPD/up.err" </dev/null; then
  EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
  KB="$(grep -E '^KAFKA_BROKERS=127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^KAFKA_BROKERS=//')"
  [ -n "$EDGE_URL" ] && grn "one-URL stack up, EDGE_URL=$EDGE_URL" || red "up script did not print EDGE_URL=<origin> last"
  [ -n "$KB" ] && grn "up script printed KAFKA_BROKERS=$KB" || red "up script did not print KAFKA_BROKERS=127.0.0.1:<port>"
  grep -qE '^ENTITY_REGISTRY_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" && grep -qE '^READ_MODELS_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" \
    && grn "up script printed ENTITY_REGISTRY_URL and READ_MODELS_URL" || red "up script did not print ENTITY_REGISTRY_URL= / READ_MODELS_URL="
  grep -qE 'ENTITY_FINGERPRINT_KEY=[A-Za-z0-9]' "$TMPD/up.log" "$TMPD/up.err" && red "up script printed the fingerprint key" || grn "up script does not print the fingerprint key"
else red "one-url-up.sh failed"; tail -30 "$TMPD/up.err" | sed 's/^/       /'; EDGE_URL=""; KB=""; fi
if [ -n "$EDGE_URL" ]; then
  for s in kafka cctns-simulator case-fir-api entity-registry-api read-side-api kavach-worker; do
    st="$($COMPOSE ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk -v s="$s" '$1==s{print $2" "$3}')"
    [[ "$st" == running* && "$st" != *unhealthy* ]] && grn "stack service $s running ($st)" || red "stack service $s not running/healthy ($st)"
  done
  PSQL="$COMPOSE exec -T postgres psql -U postgres -h 127.0.0.1"
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_journey_probe.mjs" || fail=1
  if (cd e2e && EDGE_URL="$EDGE_URL" npx playwright test -c playwright.one-url.config.ts --reporter=line) >"$TMPD/pw.log" 2>&1; then grn "Playwright one-URL journey green"
  else red "Playwright one-URL journey failed"; tail -30 "$TMPD/pw.log" | sed 's/^/       /'; fi
  if [ -n "$KB" ]; then
    KAFKA_BROKERS="$KB" PSQL_CMD="$PSQL" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 3" node "$PIPE/checks/_events_probe.mjs" journey || fail=1
    EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 KAFKA_BROKERS="$KB" PSQL_CMD="$PSQL" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 2" \
      node "$PIPE/checks/_entity_probe.mjs" journey || fail=1
  fi
  for c in $($COMPOSE ps --format '{{.Name}}' 2>/dev/null); do
    lg="$(docker logs "$c" 2>&1 || true)"
    grep -qE 'postgres://[^ :/]+:[^ @]{3,}@' <<<"$lg" && red "$c logs contain a database URL with credentials" || true
  done; grn "stack logs checked for database URLs"
  for s in entity-registry-api read-side-api; do
    c="$($COMPOSE ps --format '{{.Name}}' "$s" 2>/dev/null | head -1)"
    [ -n "$c" ] && docker logs "$c" 2>&1 | grep -qE '[0-9a-f]{64}' && red "$s logs contain a 64-hex value (fingerprint)" || grn "no fingerprint in $s logs"
  done
fi
teardown
left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
[ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"

# Aggregate: every earlier Phase 5 oracle again (one retry; retries printed for the exit report).
for p in 01 02 03 04 05; do
  if bash "$PIPE/checks/p5-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p5-$p still GREEN"
  elif bash "$PIPE/checks/p5-$p.sh" >"$TMPD/agg2" 2>&1 </dev/null; then grn "aggregate: p5-$p GREEN on retry (first run RED: $(grep RED "$TMPD/agg" | head -2 | tr '\n' ' '))"
  else red "aggregate: p5-$p RED"; grep RED "$TMPD/agg2" | head -5 | sed 's/^/       /'; fi
done
finish P5-06
