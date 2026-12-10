#!/usr/bin/env bash
# P4-06 Exit (D-P4-6, D-P4-7): the one-URL stack with Kafka, cctns-simulator, case-fir and the kavach worker; the
# P2/P3 sign-in journey still green; the event journey (FIR, finding, audit, no relay backlog) proven by the oracle on
# Kafka and in the databases; runbook, exit report, ADR record; every earlier Phase 4 oracle re-run.
source "$(dirname "$0")/_lib.sh"
echo "== P4-06 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
R="$P4/deploy-runbook.md"; X="$P4/exit-report.md"
need_file "$R" 3000; need_file "$X" 2500
grep -q -- "--set-env-vars\|--set-secrets" "$R" && red "runbook uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "runbook uses no --set-env-vars/--set-secrets"
for k in "gcloud pubsub topics create" "gcloud pubsub subscriptions create" "--push-endpoint" "--push-auth-service-account" "--dead-letter-topic" \
         "--enable-message-ordering" "gcloud scheduler jobs create http" "--oidc-service-account-email" "/internal/outbox/sweep" "/internal/cctns/poll" \
         "case-fir-api" "case_fir" "EVENT_TRANSPORT=pubsub" "--update-env-vars" "connector_cursor" "cctns.fir.v1" "forensic.finding.v1" "audit.event.v1" \
         "--project policing-apps" "asia-southeast1" "rollback\|Rollback" "update-traffic"; do
  grep -q -- "$k" "$R" && grn "runbook covers $k" || red "runbook lacks $k"
done
for k in "P4-01" "P4-02" "P4-03" "P4-04" "P4-05" "dopams-sync" "delegated-command" "CF-EVENT-ENVELOPE" "CF-AUDIT" "CF-NO-CROSS-DB" "CF-SCOPE" "Audit Ledger" "consumed_event" "dopams_sync_event"; do
  grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"
done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 4 \|' "$ADR" | grep -q "adr006-p4/exit-report.md" && grn "ADR phase 4 row links the exit report" || red "ADR phase 4 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
for l in $(grep -oE '\]\([^)#]+\)' "$ADR" | sed 's/^](//; s/)$//' | grep -v '^http'); do [ -e "docs/adr/$l" ] || red "ADR link broken: $l"; done; grn "ADR links checked"
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"
node "$PIPE/checks/_urlenv.mjs" || fail=1
need_file deploy/docker-compose/one-url-fir-inject.sh
for s in kafka cctns-simulator case-fir-api kavach-worker; do grep -qE "^  $s:" deploy/docker-compose/one-url.yml && grn "one-url.yml has service $s" || red "one-url.yml lacks service $s"; done
grep -q 'CREATE DATABASE case_fir' deploy/docker-compose/one-url-db-init.sql && grn "stack creates database case_fir" || red "one-url-db-init.sql does not create case_fir"

docker_ok || finish P4-06
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
COMPOSE="docker compose -p policing-one-url -f deploy/docker-compose/one-url.yml"
export ONE_URL_USER="oneurl.officer"
export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
teardown(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true; }
trap 'teardown; cleanup' EXIT
teardown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 3000} bash "$UP" >"$TMPD/up.log" 2>"$TMPD/up.err" </dev/null; then
  EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
  KB="$(grep -E '^KAFKA_BROKERS=127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^KAFKA_BROKERS=//')"
  [ -n "$EDGE_URL" ] && grn "one-URL stack up, EDGE_URL=$EDGE_URL" || red "up script did not print EDGE_URL=<origin> last"
  [ -n "$KB" ] && grn "up script printed KAFKA_BROKERS=$KB" || red "up script did not print KAFKA_BROKERS=127.0.0.1:<port>"
else red "one-url-up.sh failed"; tail -30 "$TMPD/up.err" | sed 's/^/       /'; EDGE_URL=""; KB=""; fi
if [ -n "$EDGE_URL" ]; then
  for s in kafka cctns-simulator case-fir-api kavach-worker; do
    st="$($COMPOSE ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk -v s="$s" '$1==s{print $2" "$3}')"
    [[ "$st" == running* && "$st" != *unhealthy* ]] && grn "stack service $s running ($st)" || red "stack service $s not running/healthy ($st)"
  done
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_journey_probe.mjs" || fail=1
  if (cd e2e && EDGE_URL="$EDGE_URL" npx playwright test -c playwright.one-url.config.ts --reporter=line) >"$TMPD/pw.log" 2>&1; then grn "Playwright one-URL journey green"
  else red "Playwright one-URL journey failed"; tail -30 "$TMPD/pw.log" | sed 's/^/       /'; fi
  if [ -n "$KB" ]; then
    KAFKA_BROKERS="$KB" PSQL_CMD="$COMPOSE exec -T postgres psql -U postgres -h 127.0.0.1" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 3" \
      node "$PIPE/checks/_events_probe.mjs" journey || fail=1
  fi
  for c in $($COMPOSE ps --format '{{.Name}}' 2>/dev/null); do
    lg="$(docker logs "$c" 2>&1 || true)"
    grep -qE 'postgres://[^ :/]+:[^ @]{3,}@' <<<"$lg" && red "$c logs contain a database URL with credentials" || true
  done; grn "stack logs checked for database URLs"
fi
teardown
left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
[ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"

# Aggregate: every earlier Phase 4 oracle again (one retry; retries printed for the exit report).
for p in 01 02 03 04 05; do
  if bash "$PIPE/checks/p4-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p4-$p still GREEN"
  elif bash "$PIPE/checks/p4-$p.sh" >"$TMPD/agg2" 2>&1 </dev/null; then grn "aggregate: p4-$p GREEN on retry (first run RED: $(grep RED "$TMPD/agg" | head -2 | tr '\n' ' '))"
  else red "aggregate: p4-$p RED"; grep RED "$TMPD/agg2" | head -5 | sed 's/^/       /'; fi
done
finish P4-06
