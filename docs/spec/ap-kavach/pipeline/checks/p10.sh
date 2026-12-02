#!/usr/bin/env bash
# Exit-criteria for P10 — Integration hub and event stream: CCTNS connector, Kafka, enrichment worker (FR-009).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
# Environment per lld/FR-009-tests.md (test compose on localhost; overridable).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p10; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P10 exit-criteria =="

for f in packages/api-integrations/src/connectors/cctns-connector.ts packages/api-integrations/src/connectors/kafka.ts \
         packages/api-integrations/src/connectors/schemas/cctns.fir.v1.json apps/kavach-api/src/events/fir-consumer.ts \
         apps/kavach-api/src/worker.ts apps/kavach-api/migrations/009_station_scope.sql \
         apps/kavach-api/vitest.resilience.config.ts apps/kavach-api/vitest.perf.config.ts; do need_file "$f"; done
preflight_gate P10

run_ok P10-ENV "test stack: kafka, kavach-db, cctns-simulator up" \
  "docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kafka kavach-db cctns-simulator"
export KAVACH_DATABASE_URL="${KAVACH_DATABASE_URL:-postgres://kavach_worker:test@localhost:55432/kavach}"
export CCTNS_SIM_DATABASE_URL="${CCTNS_SIM_DATABASE_URL:-postgres://cctns_sim_api:test@localhost:55432/cctns_sim}"
export KAFKA_BROKERS="${KAFKA_BROKERS:-localhost:9092}"
export CONNECTOR_MODE_CCTNS="${CONNECTOR_MODE_CCTNS:-simulator}"

# P10-X1  as kavach_worker
run_ok P10-X1 "worker events suite (as kavach_worker)" "KAVACH_MODE=worker npm --workspace apps/kavach-api run test -- events"
# P10-X2  THR-FR009-EXACTLY-ONCE
run_ok P10-X2 "resilience connector-kill" "npm --workspace apps/kavach-api run test:resilience -- connector-kill"
# P10-X3  NFR-2 (max <= 60 s, p95 <= 30 s) — thresholds asserted inside the perf suite (exit code)
run_ok P10-X3 "perf event-lag (NFR-2)" "npm --workspace apps/kavach-api run test:perf -- event-lag"
# P10-X4
run_ok P10-X4 "api-integrations tests + dopams regression" "npm --workspace packages/api-integrations run test && npm run test:dopams"
# Plan verification_commands
run_ok P10-V "typecheck api-integrations + kavach-api" \
  "npm --workspace packages/api-integrations run typecheck && npx tsc --noEmit -p apps/kavach-api/tsconfig.json"

human_note "reviewer: exactly-once argument (outbox watermark + re-scan + key de-dup) matches code; CONNECTOR_MODE_CCTNS=real refused without config"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P10 exit-criteria met' || echo 'RED — P10 not complete') =="
exit $fail
