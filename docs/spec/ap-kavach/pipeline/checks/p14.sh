#!/usr/bin/env bash
# Exit-criteria for P14 — Hybrid answers with citations + image analysis (FR-005 + FR-006).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (operator inputs before exit; P14-X3 is a human reviewer verdict — THR-FR006-REVIEW).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p14; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P14 exit-criteria =="

for f in apps/kavach-api/src/query/hybrid.ts apps/kavach-api/src/query/retrieval.ts apps/kavach-api/src/images/analyse.ts \
         apps/kavach-api/migrations/006_image_fr006.sql packages/api-core/src/security/field-encryption.ts \
         apps/kavach-api/eval/sets/mixed.v1.json docs/tests/fixtures/images/manifest.json \
         e2e/tests/kavach/retrieval-trace.spec.ts e2e/tests/kavach/image-analysis.spec.ts; do need_file "$f"; done
preflight_gate P14

# P14-X1
run_ok P14-X1 "kavach-api hybrid + images" "npm --workspace apps/kavach-api run test -- hybrid images"
# Evaluation environment (checks/lib/eval-env.sh, 2026-12-05): kavach DB (migrations, roles, prompts, SEALED/MIXED loaded +
# registered, D-DOCS corpus ingested with real embeddings) + D-SIM-1K (seed 42, 1000 FIRs) + MinIO, for X2 and V-perf only.
# The LLM key stays in the driver's environment; the exports live only in this shell and are applied per criterion.
EE=docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh
EVAL_ENV=$(bash "$EE" up 2>"$CHECK_LOG_DIR/eval-env.log") || { EVAL_ENV=""; red "eval-env up failed (log: $CHECK_LOG_DIR/eval-env.log)"; }
# P14-X2  THR-FR005-MIXED: eval.ts exits 0 iff 10/10 and route accuracy >= 0.90 (lld/FR-005.md §9.2)
run_ok P14-X2 "eval MIXED (10/10, route accuracy >= 90%)" "eval \"\$EVAL_ENV\" && npm --workspace apps/kavach-api run eval -- --set MIXED"
# P14-X3  PARTIAL oracle: the review export exists and the reviewer footer is filled with 0 errors (lld/FR-006.md §IMAGES10).
#   Whether the reviewer's judgement is right stays with the human gate.
#   Tightened 2026-12-06 (kits README inconsistency 2): a review marked NON-HUMAN never satisfies X3, and every
#   review file is considered (not only the alphabetically last one), so a "-human" file is not shadowed.
reviews=$(ls -1 docs/reviews/kavach-image-review-*.md 2>/dev/null)
if [ -z "$reviews" ]; then
  red "P14-X3 no docs/reviews/kavach-image-review-*.md (run eval --set IMAGES10 --export docs/reviews/ then human review)"
else
  human_ok=""
  for f in $reviews; do
    grep -q 'NON-HUMAN' "$f" && { grn "P14-X3 $f is a NON-HUMAN review (does not count)"; continue; }
    grep -qE 'Reviewer: *[^_ ][^ ]' "$f" && grep -qE 'Total factual errors: *0([^0-9]|$)' "$f" && human_ok="$f"
  done
  [ -n "$human_ok" ] && grn "P14-X3 human review $human_ok: reviewer named, total factual errors 0" \
    || red "P14-X3 no human-signed image review (reviewer named, 'Total factual errors: 0', not marked NON-HUMAN) — see docs/reviews/kits/kit-1-image-review.md"
fi
# P14-X4
run_ok P14-X4 "playwright retrieval-trace + image-analysis" "npx playwright test --config=e2e/playwright.kavach.config.ts retrieval-trace image-analysis"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
# P14-V-perf: KAVACH_ROWS_FIRST=true — NFR-1 v3 rows-ready SQL metric (AM-NFR1-ROWSFIRST adopted 2026-12-07)
run_ok P14-V-perf "perf query-latency" "eval \"\$EVAL_ENV\" && KAVACH_ROWS_FIRST=true npm --workspace apps/kavach-api run test:perf -- query-latency"
bash "$EE" down >/dev/null 2>&1   # nothing after this point needs the evaluation environment
run_ok P14-V "contracts + error codes + licences + locales" \
  "python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-error-codes.mjs apps/kavach-api && npm run check:licences && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
mobile_first_static P14-UI apps/kavach-ui/src
citizen_bilingual P14-UI

human_note "before exit (operator): LLM key (embeddings+chat+vision), licensed public corpus + MIXED set, 10 test images, image reviewer"
human_note "reviewer: UD-001 unmasked images only under IMAGE_POLICY=testing; external-API notice visible before upload"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P14 exit-criteria met' || echo 'RED — P14 not complete') =="
exit $fail
