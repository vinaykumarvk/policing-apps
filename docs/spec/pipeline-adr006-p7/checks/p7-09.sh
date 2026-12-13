#!/usr/bin/env bash
# P7-09 Exit (D-P7-9): one trace from the shell to a Kafka consumer, on the one-URL stack and on kind; the exit report,
# the cloud rollout runbook and ADR row 7; every earlier Phase 7 oracle re-run. ADR exit criterion: "One trace follows
# a request from the shell to a Kafka consumer".
source "$(dirname "$0")/_lib.sh"
echo "== P7-09 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
RB="$P7/deploy-runbook.md"; X="$P7/exit-report.md"
need_file "$RB" 4000; need_file "$X" 3000
grep -q -- "--set-env-vars\|--set-secrets" "$RB" && red "runbook uses --set-env-vars/--set-secrets (policing-deploy §4)" || grn "runbook uses no --set-env-vars/--set-secrets"
for k in "otel-collector" "googlecloud" "roles/cloudtrace.agent" "network-interfaces\|Direct VPC" "ingress" "internal" "INTERNAL_CALLER_EMAILS" "callers.json" \
         "X-Serverless-Authorization" "roles/run.invoker" "workload_identity_provider\|Workload Identity" "environment.*production\|production environment" \
         "export-cloudrun-snapshots" "render-manifests" "services replace" "update-traffic" "--to-revisions\|--to-tags" "rollback\|Rollback" \
         "--project policing-apps" "asia-southeast1" "Pub/Sub" "Cloud Trace" "one service at a time\|one at a time" "announce"; do
  grep -qi -- "$k" "$RB" && grn "runbook covers $k" || red "runbook lacks $k"
done
for k in P7-01 P7-02 P7-03 P7-04 P7-05 P7-06 P7-07 P7-08 OD-P7-1 OD-P7-2 OD-P7-3 OD-P7-4 OD-P7-5 D-P7-1 D-P7-2 D-P7-3 D-P7-4 D-P7-5 D-P7-6 D-P7-7 D-P7-8 D-P7-9 \
         R-P7-1 R-P7-2 R-P7-3 R-P7-4 R-P7-5 R-P7-6 CF-TRACE "entity.observed.v1" "AuthorizationPolicy" "kind" "Jaeger"; do
  grep -qi -- "$k" "$X" && grn "exit report covers: $k" || red "exit report lacks: $k"
done
ADR=docs/adr/006-unified-police-platform-microservices.md
grep -E '^\| 7 \|' "$ADR" | grep -q "adr006-p7/exit-report.md" && grn "ADR phase 7 row links the exit report" || red "ADR phase 7 row has no exit-report link"
grep -q '^\*\*Status\*\*: Accepted' "$ADR" && grn "ADR still Accepted" || red "ADR status changed"
removed="$(git diff "$BASE" -- "$ADR" | grep -c '^-[^-]')"; [ "$removed" -le 2 ] && grn "ADR edit limited to the status note ($removed lines removed)" || red "ADR rewritten beyond the status note ($removed lines removed)"

docker_ok || finish P7-09
disk_guard 30 || finish P7-09
# 1. the one-URL stack (Kafka)
trap 'stack_down >/dev/null; bash deploy/kind/down.sh >/dev/null 2>&1; cleanup' EXIT
if stack_up; then
  LABEL=one-url EDGE_URL="$EDGE_URL" JAEGER_URL="$JAEGER_URL" OTLP_HTTP_URL="$OTLP_HTTP_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 \
    node "$PIPE/checks/_trace_journey.mjs" || fail=1
  # earlier phases' journeys on the same stack still pass (P2/P3 sign-in and launches, P5 entity journey)
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$P5C/_journey_probe.mjs" >"$TMPD/j.log" 2>&1 && grn "P2/P3 journey still green" || { red "P2/P3 journey RED"; grep RED "$TMPD/j.log" | head -5 | sed 's/^/       /'; }
  if [ -n "${KAFKA_BROKERS:-}" ]; then
    PSQL="$COMPOSE exec -T postgres psql -U postgres -h 127.0.0.1"
    EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 KAFKA_BROKERS="$KAFKA_BROKERS" PSQL_CMD="$PSQL" FIR_INJECT_CMD="bash deploy/docker-compose/one-url-fir-inject.sh 2" \
      node "$P5C/_entity_probe.mjs" journey >"$TMPD/en.log" 2>&1 && grn "P5 entity journey still green" || { red "P5 entity journey RED"; grep RED "$TMPD/en.log" | head -5 | sed 's/^/       /'; }
  else red "up script did not print KAFKA_BROKERS (P5 journey not run)"; fi
fi
stack_down
# 2. kind (on-prem manifests, Istio mTLS)
export ONE_URL_USER="oneurl.officer" ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
bash deploy/kind/down.sh >/dev/null 2>&1 || true
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 3600} bash deploy/kind/up.sh >"$TMPD/kup.log" 2>"$TMPD/kup.err" </dev/null; then
  KE="$(tail -1 "$TMPD/kup.log" | sed -n 's/^KIND_EDGE_URL=//p')"
  KJ="$(grep -E '^KIND_JAEGER_URL=' "$TMPD/kup.log" | tail -1 | sed 's/^KIND_JAEGER_URL=//')"
  KO="$(grep -E '^KIND_OTLP_HTTP_URL=' "$TMPD/kup.log" | tail -1 | sed 's/^KIND_OTLP_HTTP_URL=//')"
  if [ -n "$KE" ] && [ -n "$KJ" ] && [ -n "$KO" ]; then
    LABEL=kind EDGE_URL="$KE" JAEGER_URL="$KJ" OTLP_HTTP_URL="$KO" node "$PIPE/checks/_trace_journey.mjs" || fail=1
  else red "kind up.sh did not print KIND_EDGE_URL / KIND_JAEGER_URL / KIND_OTLP_HTTP_URL"; fi
else red "deploy/kind/up.sh failed"; tail -20 "$TMPD/kup.err" | sed 's/^/       /'; fi
bash deploy/kind/down.sh >/dev/null 2>&1 || true

# Aggregate: every earlier Phase 7 oracle again (one retry; retries printed for the exit report).
for p in 01 02 03 04 05 06 07 08; do
  if bash "$PIPE/checks/p7-$p.sh" >"$TMPD/agg" 2>&1 </dev/null; then grn "aggregate: p7-$p still GREEN"
  elif bash "$PIPE/checks/p7-$p.sh" >"$TMPD/agg2" 2>&1 </dev/null; then grn "aggregate: p7-$p GREEN on retry (first run RED: $(grep RED "$TMPD/agg" | head -2 | tr '\n' ' '))"
  else red "aggregate: p7-$p RED"; grep RED "$TMPD/agg2" | head -5 | sed 's/^/       /'; fi
done
finish P7-09
