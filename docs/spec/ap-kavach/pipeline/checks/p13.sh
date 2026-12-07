#!/usr/bin/env bash
# Exit-criteria for P13 — Natural-language query over CCTNS (FR-004).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (before exit the operator supplies the LLM API key and the held-out SEALED set; cloud LLM on synthetic data).
# The LLM key is taken from the driver's environment only (never from .env files).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p13; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P13 exit-criteria =="

for f in apps/kavach-api/src/query/sql-validator.ts apps/kavach-api/src/query/executor.ts apps/kavach-api/src/routes/query.routes.ts \
         apps/kavach-api/scripts/eval.ts apps/kavach-api/eval/sets/sealed.v1.json apps/kavach-api/migrations/004_query_fr004.sql \
         apps/kavach-ui/src/views/QueryConsole.tsx e2e/tests/kavach/query-console.spec.ts; do need_file "$f"; done
preflight_gate P13

# P13-X1  THR-FR004-SCOPE-ESCAPE (as the real non-superuser kavach_api login)
run_ok P13-X1 "kavach-api sql-validator + query + scope-escape" "npm --workspace apps/kavach-api run test -- sql-validator query scope-escape"
# Evaluation environment (checks/lib/eval-env.sh, 2026-12-05): kavach DB (migrations, roles, prompts, SEALED/MIXED loaded +
# registered, D-DOCS corpus) + D-SIM-1K (seed 42, 1000 FIRs) + MinIO, for the real-gateway criteria X2 and X4 only.
# The LLM key stays in the driver's environment; the exports live only in this shell and are applied per criterion.
EE=docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh
EVAL_ENV=$(bash "$EE" up 2>"$CHECK_LOG_DIR/eval-env.log") || { EVAL_ENV=""; red "eval-env up failed (log: $CHECK_LOG_DIR/eval-env.log)"; }
# P13-X2  THR-FR004-ACCURACY >= 45/50; eval.ts exits 0 iff pass (lld/FR-004.md §13.3)
run_ok P13-X2 "eval SEALED (>= 45/50, real gateway, synthetic data)" "eval \"\$EVAL_ENV\" && npm --workspace apps/kavach-api run eval -- --set SEALED"
# P13-X3
run_ok P13-X3 "playwright query-console" "npx playwright test --config=e2e/playwright.kavach.config.ts query-console"
# P13-X4  NFR-1 p95 — thresholds asserted inside the perf suite (exit code); KAVACH_ROWS_FIRST=true measures the adopted
#         NFR-1 v3 SQL metric (rows-ready p95, AM-NFR1-ROWSFIRST adopted 2026-12-07; full answer reported, not gated)
run_ok P13-X4 "perf query-latency (NFR-1)" "eval \"\$EVAL_ENV\" && KAVACH_ROWS_FIRST=true npm --workspace apps/kavach-api run test:perf -- query-latency"
bash "$EE" down >/dev/null 2>&1   # nothing after this point needs the evaluation environment
# P13-X5
puda_no_new_failures P13-X5   # amended 2026-12-03: same known-failure baseline as P08-X2

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P13-V "api-core nl-query-routes.puda" "npm --workspace packages/api-core run test -- nl-query-routes.puda"
run_ok P13-V "contracts + error codes + locales" \
  "python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-error-codes.mjs apps/kavach-api && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
mobile_first_static P13-UI apps/kavach-ui/src
citizen_bilingual P13-UI

# AM-P07-NL (part): dopams/forensic NL query is hierarchy-scoped (runNlQuery scoped pipeline or path filter)
run_ok P13-AM-P07-NL "dopams + forensic NL query return no out-of-scope rows" "npm run test:dopams -- nl-query-scope && npm run test:forensic -- nl-query-scope"
human_note "before exit (operator): LLM API key in env + held-out SEALED set (50) — approve only if the sealed set was never shown to the agent"
human_note "reviewer: rationale from rows after execution; scope by RLS bind_scope; accuracy never repaired by editing the sealed set"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P13 exit-criteria met' || echo 'RED — P13 not complete') =="
exit $fail
