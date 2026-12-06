#!/usr/bin/env bash
# Exit-criteria for P03 — CCTNS simulator: schema, synthetic generator, REST (FR-002 + FR-003).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto (every criterion is a command).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p03; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P03 exit-criteria =="

for f in apps/cctns-simulator/package.json apps/cctns-simulator/openapi.yaml apps/cctns-simulator/migrations/001_cctns_schema.sql \
         apps/cctns-simulator/migrations-grants/grants.sql apps/cctns-simulator/test/fixtures/golden-seed-42-firs-1000.sha256 \
         apps/cctns-simulator/test/contract/cctns.contract.test.ts Dockerfile.cctns-simulator; do need_file "$f"; done
preflight_gate P03

# P03-X1  001 is a byte copy of the spec DDL
cmp -s apps/cctns-simulator/migrations/001_cctns_schema.sql docs/spec/ap-kavach/data-model/schema-cctns-sim.sql \
  && grn "P03-X1 001_cctns_schema.sql byte-identical to schema-cctns-sim.sql" || red "P03-X1 001_cctns_schema.sql differs from schema-cctns-sim.sql"

# P03-X2  all unit/DB/integration TCs
run_ok P03-X2 "cctns-simulator test (all)" "npm --workspace apps/cctns-simulator run test"

# P03-X3  truth isolation as cctns_sim_api / kavach_api (TS-FR002-DB-01)
run_ok P03-X3 "truth-isolation as runtime logins" "npm --workspace apps/cctns-simulator run test -- truth-isolation"

# P03-X4  contract test against a running simulator (started here, stopped on exit)
srv_log="$CHECK_LOG_DIR/sim-server.log"
# CCTNS_SIM_PORT: override when 8090 is taken on the check host (default unchanged)
sim_port="${CCTNS_SIM_PORT:-8090}"
PORT="$sim_port" npm --workspace apps/cctns-simulator run start >"$srv_log" 2>&1 &
srv=$!
trap 'pkill -P $srv 2>/dev/null; kill $srv 2>/dev/null' EXIT
for i in $(seq 1 60); do curl -fsS -o /dev/null http://localhost:$sim_port/health 2>/dev/null && break; sleep 1; done
run_ok P03-X4 "contract test (CCTNS_SIM_BASE_URL=http://localhost:$sim_port/cctns/v1)" \
  "CCTNS_SIM_BASE_URL=http://localhost:$sim_port/cctns/v1 npm --workspace apps/cctns-simulator run test:contract"
pkill -P $srv 2>/dev/null; kill $srv 2>/dev/null; trap - EXIT

# P03-X5  THR-FR002-LOAD: 100k FIRs <= 1800 s on 4 vCPU. Plan uses GNU /usr/bin/time -f %e (not on macOS);
#   timed with bash SECONDS instead. The 4-vCPU reference host is not asserted here.
start=$SECONDS
run_ok P03-X5 "generate --seed 42 --firs 100000 --profile train" \
  "npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 100000 --profile train"
el=$((SECONDS - start))
[ "$el" -le 1800 ] && grn "P03-X5 generate took ${el}s (<= 1800)" || red "P03-X5 generate took ${el}s (> 1800, THR-FR002-LOAD)"

# P03-X6
run_ok P03-X6 "data-model/verify.sh + contracts/validate.py" \
  "bash docs/spec/ap-kavach/data-model/verify.sh && python3 docs/spec/ap-kavach/contracts/validate.py"
run_ok P03-G "error-code closure + licences" "node scripts/check-error-codes.mjs apps/cctns-simulator && npm run check:licences"

human_note "release: NCRB 2022 share confirmation (O-3); Telugu native review of names/districts/heads (O-2); seasonality source (O-1)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P03 exit-criteria met' || echo 'RED — P03 not complete') =="
exit $fail
