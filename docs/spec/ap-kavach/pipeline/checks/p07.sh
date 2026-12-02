#!/usr/bin/env bash
# Exit-criteria for P07 — AP hierarchy, postings and jurisdiction scoping (FR-008).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (operator org-unit-map review before the backfill; backfill is a data repair; branding/emblem).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p07; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P07 exit-criteria =="

for f in apps/platform-api/src/migrations/005_hierarchy_postings.sql apps/platform-api/src/migrations/006_hierarchy_parent_level.sql \
         packages/authz/src/scope.ts packages/api-core/src/auth/data-scope.ts deploy/hierarchy/org-unit-map.csv \
         apps/dopams-api/migrations/067_org_unit_hierarchy_path.sql apps/forensic-api/migrations/049_org_unit_hierarchy_path.sql \
         apps/social-media-api/migrations/069_org_unit_hierarchy_path.sql apps/platform-web/src/components/PostingEditor.tsx \
         e2e/tests/platform-posting-editor.spec.ts; do need_file "$f"; done
preflight_gate P07

# P07-X1
run_ok P07-X1 "authz + platform-api hierarchy/postings/registry" \
  "npm --workspace packages/authz run test && npm --workspace apps/platform-api run test -- hierarchy postings registry"
# P07-X2
run_ok P07-X2 "scope suites (3 APIs)" "npm run test:dopams -- scope && npm run test:forensic -- scope && npm run test:social-media -- scope"
# P07-X3  backfill probe (committed script; env P07_PROBE_{DOPAMS,FORENSIC,SM}_URL)
run_ok P07-X3 "every mapped org unit backfilled" "bash docs/spec/ap-kavach/pipeline/checks/lib/p07-backfill-probe.sh"
# P07-X4
run_ok P07-X4 "playwright platform-posting-editor" "npx playwright test e2e/tests/platform-posting-editor.spec.ts"
# P07-X5
run_ok P07-X5 "verify.sh + baseline regression" \
  "bash docs/spec/ap-kavach/data-model/verify.sh && npm run test:dopams && npm run test:forensic && npm run test:social-media"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P07-V "contracts + locales" "python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
mobile_first_static P07-UI apps/platform-web/src
citizen_bilingual P07-UI

human_note "before start (operator): review deploy/hierarchy/org-unit-map.csv (FR-008 O-3) — approve this gate only if it was reviewed"
human_note "security-review: posting writes admin-only + audited; out-of-scope filters refused; NULL units = state node"
human_note "release: AP emblem + licence (O-4); Telugu review of unit names/role labels (O-2); future postings (O-1)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P07 exit-criteria met' || echo 'RED — P07 not complete') =="
exit $fail
