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
# P17-X1 (AM-013-2): every evaluation run completed and every model has a recorded verdict consistent with its thresholds
run_ok P17-X1 "evaluate --all --verdicts (all runs completed, verdicts recorded)" "cd services/analytics && python -m kavach_analytics.evaluate --all --verdicts"
# P17-X1b (AM-013-2): >= 1 APPROVED version per serving capability (hotspot, forecast, anomaly, risk)
run_ok P17-X1b "evaluate --capabilities (>= 1 APPROVED per capability)" "cd services/analytics && python -m kavach_analytics.evaluate --capabilities"
# P17-X2
run_ok P17-X2 "kavach-api evaluation" "npm --workspace apps/kavach-api run test -- evaluation"
# P17-X4
run_ok P17-X4 "playwright model-evaluation" "npx playwright test --config=e2e/playwright.kavach.config.ts model-evaluation"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P17-V-py "analytics eval tests" \
  "cd services/analytics && pytest -q tests/test_eval_sets.py tests/test_evaluate_transitions.py tests/test_pass_rule.py tests/test_cli.py"
# Evaluation environment (checks/lib/eval-env.sh, 2026-12-05) for the recorded runs: kavach DB with llm-sealed / llm-mixed
# registered (KAVACH_MIGRATOR_DATABASE_URL for recordLlmRouteRun), D-SIM-1K, D-DOCS corpus, MinIO. LLM key: driver's env only.
EE=docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh
EVAL_ENV=$(bash "$EE" up 2>"$CHECK_LOG_DIR/eval-env.log") || { EVAL_ENV=""; red "eval-env up failed (log: $CHECK_LOG_DIR/eval-env.log)"; }
run_ok P17-V-rec "recorded SEALED + MIXED runs (needs LLM key in env)" \
  "eval \"\$EVAL_ENV\" && npm --workspace apps/kavach-api run eval -- --set SEALED --record && npm --workspace apps/kavach-api run eval -- --set MIXED --record"
bash "$EE" down >/dev/null 2>&1
run_ok P17-V-contracts "check:locales + contracts" "npm run check:locales && python3 docs/spec/ap-kavach/contracts/validate.py"
mobile_first_static P17-UI apps/kavach-ui/src
citizen_bilingual P17-UI

human_note "before exit (operator): LLM API key for recorded runs; UAT report reviewed; only the harness moves model status"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P17 exit-criteria met' || echo 'RED — P17 not complete') =="
exit $fail
