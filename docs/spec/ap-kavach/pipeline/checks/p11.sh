#!/usr/bin/env bash
# Exit-criteria for P11 — AI sign-off gate core: @puda/ai-signoff, generic + federated routes, expiry, kavach queue UI (FR-012 core).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p11; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P11 exit-criteria =="

for f in packages/ai-signoff/src/signoff.ts packages/ai-signoff/src/routes.ts packages/ai-signoff/src/__tests__/single-write-path.test.ts \
         apps/kavach-api/src/routes/signoff-queue.routes.ts apps/kavach-api/migrations/012_runtime_roles_fr012.sql \
         apps/kavach-ui/src/views/SignOffQueue.tsx e2e/tests/kavach/signoff-queue.spec.ts; do need_file "$f"; done

# P11-X3 (cheap)  single write path: no INSERT INTO ai_signoff outside packages/ai-signoff
n=$(grep -rnE 'INSERT INTO ai_signoff' apps packages 2>/dev/null | grep -v '/node_modules/' | grep -v '^packages/ai-signoff/' | wc -l | tr -d ' ')
expect_zero P11-X3 "INSERT INTO ai_signoff outside packages/ai-signoff" "$n"
preflight_gate P11

run_ok P11-ENV "test stack: kavach-db up" "docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db"
export NODE_ENV=test AUTH_DIRECT_LOGIN=true DATABASE_SSL=false

# P11-X1
run_ok P11-X1 "ai-signoff build + unit/db/routes/single-write-path" \
  "npm --workspace packages/ai-signoff run build && npm --workspace packages/ai-signoff run test -- unit db routes single-write-path"
# P11-X2
run_ok P11-X2 "kavach-api signoff-queue/signoff-expiry/audit/authz-matrix" \
  "npm --workspace apps/kavach-api run test -- signoff-queue signoff-expiry audit authz-matrix"
# P11-X4
run_ok P11-X4 "playwright signoff-queue (3 projects)" "npx playwright test --config=e2e/playwright.kavach.config.ts signoff-queue"
# P11-X5
run_ok P11-X5 "data-model/verify.sh" "bash docs/spec/ap-kavach/data-model/verify.sh"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P11-V "platform-api delegation-tokens" "npm --workspace apps/platform-api run test -- delegation-tokens"
run_ok P11-V "contracts + error codes + locales" \
  "python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-error-codes.mjs apps/kavach-api packages/ai-signoff && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
mobile_first_static P11-UI apps/kavach-ui/src
citizen_bilingual P11-UI

human_note "security-review: human principal only; rank/node/time never from body; delegation exchange never widens claims"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P11 exit-criteria met' || echo 'RED — P11 not complete') =="
exit $fail
