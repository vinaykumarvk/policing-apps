#!/usr/bin/env bash
# Exit-criteria for P18 — Patrol and resource recommendations (FR-014).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p18; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P18 exit-criteria =="

for f in apps/kavach-api/migrations/014_recommendations_fr014.sql apps/kavach-api/src/routes/recommendations.routes.ts \
         services/analytics/kavach_analytics/recommend.py services/analytics/tests/test_recommend.py \
         apps/kavach-ui/src/views/Recommendations.tsx e2e/tests/kavach/recommendations.spec.ts; do need_file "$f"; done
preflight_gate P18

# P18-X1
run_ok P18-X1 "kavach-api recommendations + state-machines" "npm --workspace apps/kavach-api run test -- recommendations state-machines"
# P18-X2
run_ok P18-X2 "analytics test_recommend" "cd services/analytics && pytest -q tests/test_recommend.py"
# P18-X3  incl. AT-FR011-E09
run_ok P18-X3 "playwright recommendations + role-dashboard" "npx playwright test --config=e2e/playwright.kavach.config.ts recommendations role-dashboard"
# P18-X4
run_ok P18-X4 "data-model/verify.sh" "bash docs/spec/ap-kavach/data-model/verify.sh"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P18-V "analytics auth + analytics-client + authz/audit" \
  "(cd services/analytics && pytest -q tests/test_auth.py) && npm --workspace apps/kavach-api run test -- analytics-client authz-matrix audit"
run_ok P18-V "contracts + locales" \
  "python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
mobile_first_static P18-UI apps/kavach-ui/src
citizen_bilingual P18-UI

human_note "release: synthetic station-strength labelling accepted for demos (FR-014 O-2)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P18 exit-criteria met' || echo 'RED — P18 not complete') =="
exit $fail
