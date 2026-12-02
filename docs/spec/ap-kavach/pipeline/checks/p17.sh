#!/usr/bin/env bash
# Exit-criteria for P17 — Evaluation harness, UAT report and CI model gate (FR-013).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (operator supplies the LLM key for recorded SEALED/MIXED runs before exit; a failing model gate is a
# model result to be recorded, not repaired — human decides).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p17; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P17 exit-criteria =="

for f in services/analytics/kavach_analytics/evaluate.py services/analytics/kavach_analytics/data/thresholds.json \
         services/analytics/scripts/sync-thresholds.mjs apps/kavach-api/migrations/013_evaluation_fr013.sql \
         apps/kavach-api/src/routes/evaluation.routes.ts apps/kavach-ui/src/views/ModelEvaluation.tsx \
         e2e/tests/kavach/model-evaluation.spec.ts .github/workflows/kavach-model-gate.yml; do need_file "$f"; done
preflight_gate P17

# P17-X3 (cheap)
run_ok P17-X3 "sync-thresholds --check" "node services/analytics/scripts/sync-thresholds.mjs --check"
# P17-X1  every THR-MODEL-* met; >= 1 APPROVED version per serving model (evaluate --ci exit code)
run_ok P17-X1 "evaluate --all --ci" "cd services/analytics && python -m kavach_analytics.evaluate --all --ci"
# P17-X2
run_ok P17-X2 "kavach-api evaluation" "npm --workspace apps/kavach-api run test -- evaluation"
# P17-X4
run_ok P17-X4 "playwright model-evaluation" "npx playwright test --config=e2e/playwright.kavach.config.ts model-evaluation"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P17-V "analytics eval tests" \
  "cd services/analytics && pytest -q tests/test_eval_sets.py tests/test_evaluate_transitions.py tests/test_pass_rule.py tests/test_cli.py"
run_ok P17-V "recorded SEALED + MIXED runs (needs LLM key in env)" \
  "npm --workspace apps/kavach-api run eval -- --set SEALED --record && npm --workspace apps/kavach-api run eval -- --set MIXED --record"
run_ok P17-V "check:locales + contracts" "npm run check:locales && python3 docs/spec/ap-kavach/contracts/validate.py"
mobile_first_static P17-UI apps/kavach-ui/src
citizen_bilingual P17-UI

human_note "before exit (operator): LLM API key for recorded runs; UAT report reviewed; only the harness moves model status"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P17 exit-criteria met' || echo 'RED — P17 not complete') =="
exit $fail
