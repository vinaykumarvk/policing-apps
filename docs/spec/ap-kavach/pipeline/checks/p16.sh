#!/usr/bin/env bash
# Exit-criteria for P16 — Crime map, alert rules/alerts and role dashboards (FR-011).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (AMB-28 Survey of India depiction check + boundary licence before exit — a manual judgement).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p16; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P16 exit-criteria =="

for f in apps/kavach-api/migrations/011_map_dashboards_fr011.sql apps/kavach-api/src/routes/map.routes.ts \
         apps/kavach-api/src/routes/dashboards.routes.ts apps/kavach-ui/src/views/CrimeMap.tsx apps/kavach-ui/src/views/RoleDashboard.tsx \
         e2e/tests/kavach/crime-map.spec.ts e2e/tests/kavach/role-dashboard.spec.ts; do need_file "$f"; done
# P16-X4 (cheap)  CAV-B09: no FR-011 route reads analytics.risk_score
need_dir apps/kavach-api/src/routes
expect_zero P16-X4 "analytics.risk_score in apps/kavach-api/src/routes" "$(count_re 'analytics\.risk_score' - apps/kavach-api/src/routes)"
preflight_gate P16

# P16-X1
run_ok P16-X1 "kavach-api map/alerts/dashboards/state-machines" "npm --workspace apps/kavach-api run test -- map alerts dashboards state-machines"
# P16-X2
run_ok P16-X2 "playwright crime-map/alert-rules/alerts/role-dashboard (3 projects)" \
  "npx playwright test --config=e2e/playwright.kavach.config.ts crime-map alert-rules alerts role-dashboard"
# P16-X3  NFR-3 (p95 <= 2 s, error rate <= 1%) — thresholds asserted inside the load suite (exit code)
run_ok P16-X3 "load dashboards (NFR-3)" "npm --workspace apps/kavach-api run test:load -- dashboards"
# P16-X5
run_ok P16-X5 "a11y (0 serious/critical)" "npm run test:e2e:a11y"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P16-V "authz-matrix + audit" "npm --workspace apps/kavach-api run test -- authz-matrix audit"
run_ok P16-V "locales + verify.sh + contracts + error codes + licences" \
  "node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs && bash docs/spec/ap-kavach/data-model/verify.sh && python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-error-codes.mjs apps/kavach-api && npm run check:licences"
mobile_first_static P16-UI apps/kavach-ui/src
citizen_bilingual P16-UI

human_note "before exit (operator): AMB-28 Survey of India depiction check; boundary dataset + licence in analytics.area_boundary (O-1, CAV-B01)"
human_note "release: manual keyboard + screen-reader pass (AT-FR011-17)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P16 exit-criteria met' || echo 'RED — P16 not complete') =="
exit $fail
