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
# P08-X2
# P08-X2 (amended 2026-12-02, P08 escalation): PUDA must show NO NEW failures versus base 1f10ff6.
# Known base failures: docs/reviews/P08-puda-known-failures.txt (PUDA login returns its token only as a cookie).
if [ -z "${PUDA_TEST_DATABASE_URL:-}" ]; then red "P08-X2 PUDA_TEST_DATABASE_URL not set (use checks/lib/test-env.sh up)"; else
  pj="$(cd "$CHECK_LOG_DIR" && pwd)/P08-X2.json"
  ( cd apps/api && env DATABASE_URL="$PUDA_TEST_DATABASE_URL" DATABASE_URL_TEST="$PUDA_TEST_DATABASE_URL" DATABASE_SSL=false NODE_ENV=test VITEST=true \
      JWT_SECRET="p08-x2-test-$$" ALLOWED_ORIGINS=http://localhost:5173 RATE_LIMIT_MAX=10000 AADHAR_OTP_DEV_BYPASS=false \
      npx vitest run --reporter=json --outputFile="$pj" ) >"$CHECK_LOG_DIR/P08-X2.log" 2>&1
  python3 - "$pj" docs/reviews/P08-puda-known-failures.txt <<'PY' && grn "P08-X2 PUDA: no new failures versus base" || red "P08-X2 PUDA: new failures or suite did not run (log: $CHECK_LOG_DIR/P08-X2.log)"
import json,sys,re
norm=lambda t: re.sub(r"\s*[›>]\s*"," > ",t.strip())
d=json.load(open(sys.argv[1]))
known={norm(l) for l in open(sys.argv[2]) if l.strip() and not l.startswith("#")}
failed=set(); passed=0
for f in d["testResults"]:
    fn="apps/api/"+f["name"].split("apps/api/")[-1]
    for a in f["assertionResults"]:
        if a["status"]=="failed": failed.add(norm(fn+" > "+" > ".join(a["ancestorTitles"]+[a["title"]])))
        elif a["status"]=="passed": passed+=1
new=sorted(failed-known)
print(f"  ..   PUDA passed={passed} failed={len(failed)} known={len(known)} new={len(new)}")
for n in new: print("  ..   NEW:",n)
sys.exit(0 if passed>500 and not new else 1)
PY
fi
# P08-X4
baseline_regression P08-X4
# Plan verification_commands
run_ok P08-V "build:packages" "npm run build:packages"

human_note "reviewer: PUDA {summary,data,citations} byte-compatible with hooks off; masking before every provider call"
human_note "PPB-001 acknowledged: synthetic data only reaches a cloud LLM"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P08 exit-criteria met' || echo 'RED — P08 not complete') =="
exit $fail
