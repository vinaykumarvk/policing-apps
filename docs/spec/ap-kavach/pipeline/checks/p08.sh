#!/usr/bin/env bash
# Exit-criteria for P08 — LLM gateway route layer, PII masker, embed + vision, NL-query hooks (api-core; C-01..C-04).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p08; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P08 exit-criteria =="

for f in packages/api-core/src/__tests__/nl-query-routes.puda.test.ts packages/api-core/src/llm/route-call.ts \
         packages/api-core/src/llm/pii-masker.ts packages/api-core/src/llm/embed.ts packages/api-core/src/llm/vision.ts \
         packages/api-core/src/__tests__/llm-route-call.test.ts packages/api-core/src/__tests__/pii-masker.test.ts \
         packages/api-core/src/migrations/shared/011_prediction_log_route.sql; do need_file "$f"; done

# P08-X3 (cheap)  no provider SDK import outside the gateway (BR-G2, AT-FR004-24); excludes packages/api-core/src/llm/** and apps/api/**
n=$(grep -rnE --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' \
      "from ['\"](openai|@anthropic-ai/sdk|@google/generative-ai)" apps packages 2>/dev/null \
    | grep -v '/node_modules/' | grep -v '^packages/api-core/src/llm/' | grep -v '^apps/api/' | wc -l | tr -d ' ')
expect_zero P08-X3 "provider SDK imports outside packages/api-core/src/llm" "$n"
preflight_gate P08

# P08-X1
run_ok P08-X1 "api-core nl-query-routes.puda + llm + pii-masker" "npm --workspace packages/api-core run test -- nl-query-routes.puda llm pii-masker"
# P08-PPB001 (amended 2026-12-05, phased-plan AM-PPB001; LLD FR-004 AM-PPB001-1..4): masker name rules (Telugu
# default-deny, Latin gazetteer, allow-lists, ordering) + recall / over-mask metrics on the PPB-001 development set
# (amended 2026-12-05, repair round AM-PPB001-5: + pii-masker-repair regression tests and gateway catalog masking)
run_ok P08-PPB001 "PII masker name rules + security-review regressions + PPB-001 metrics (pii-masker*, llm-route-call)" \
  "npm --workspace packages/api-core run test -- pii-masker pii-masker-names pii-masker-repair pii-masker-metrics llm-route-call"
# P08-X2
# P08-X2 (amended 2026-12-02): PUDA shows no new failures versus base 1f10ff6
puda_no_new_failures P08-X2
# P08-X4
baseline_regression P08-X4
# Plan verification_commands
run_ok P08-V "build:packages" "npm run build:packages"

human_note "reviewer: PUDA {summary,data,citations} byte-compatible with hooks off; masking before every provider call"
human_note "PPB-001 (AM-PPB001, repair AM-PPB001-R): SU-PII-MASKER v5 (strict mode for questions/rows, document mode for document text and catalog parts; P08-PPB001); re-embed existing corpora after upgrade; held-back targets partly missed at single scoring (LLD FR-004 AM-PPB001-3/5/6); operator decides per AM-PPB001-4 before real data reaches a cloud LLM — until then synthetic data only"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P08 exit-criteria met' || echo 'RED — P08 not complete') =="
exit $fail
