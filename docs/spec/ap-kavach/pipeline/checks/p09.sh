#!/usr/bin/env bash
# Exit-criteria for P09 — kavach-api skeleton + kavach identity + kavach-ui shell + kavach DB role split.
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
# Test stack: deploy/kavach-demo/docker-compose.test.yml (kavach-db on localhost:55432, test password "test" per
# lld/FR-009-tests.md Environment). URLs below are overridable; only local throwaway DBs are probed.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p09; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh
. docs/spec/ap-kavach/pipeline/checks/lib/sql-probe.sh

echo "== P09 exit-criteria =="

for f in apps/kavach-api/package.json apps/kavach-api/scripts/migrate.ts apps/kavach-api/migrations/001_kavach_schema.sql \
         apps/kavach-api/migrations/002_post_signoff.sql apps/kavach-api/migrations-grants/grants.sql Dockerfile.kavach-api \
         apps/kavach-ui/package.json apps/kavach-ui/src/App.tsx apps/kavach-ui/src/SsoGate.tsx \
         e2e/playwright.kavach.config.ts deploy/kavach-demo/docker-compose.test.yml; do need_file "$f"; done
preflight_gate P09

# Byte copies (plan verification_commands)
cmp -s apps/kavach-api/migrations/001_kavach_schema.sql docs/spec/ap-kavach/data-model/schema-kavach.sql \
  && grn "001_kavach_schema.sql byte copy" || red "001_kavach_schema.sql differs from schema-kavach.sql"
cmp -s apps/kavach-api/migrations/002_post_signoff.sql docs/spec/ap-kavach/data-model/schema-kavach-post-signoff.sql \
  && grn "002_post_signoff.sql byte copy" || red "002_post_signoff.sql differs from schema-kavach-post-signoff.sql"

run_ok P09-ENV "test stack: kavach-db up" "docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db"

# P09-X1  migrate twice; 2nd run applies nothing; allow-list skip lines present
export KAVACH_DATABASE_URL="${KAVACH_DATABASE_URL:-postgres://kavach_migrator:test@localhost:55432/kavach}"
run_ok P09-X1 "kavach migrate #1" "npm --workspace apps/kavach-api run migrate"
run_ok P09-X1 "kavach migrate #2" "npm --workspace apps/kavach-api run migrate"
m2="$CHECK_LOG_DIR/P09-X1.log"
grep -qE 'Applied 0 new migration|Processed 0' "$m2" 2>/dev/null && grn "P09-X1 second run applied nothing" || red "P09-X1 second run did not report 0 applied"
grep -q '001_config_governance' "$m2" 2>/dev/null && grep -q '005_idempotency_cache' "$m2" 2>/dev/null \
  && grn "P09-X1 allow-list skip lines (001_config_governance, 005_idempotency_cache)" || red "P09-X1 allow-list skip lines missing"

# P09-X2
run_ok P09-X2 "kavach-api test" "npm --workspace apps/kavach-api run test"

# P09-X3  as kavach_api: select from analytics.risk_score -> permission denied (FR-015 TC-079)
P09_KAVACH_API_URL="${P09_KAVACH_API_URL:-postgres://kavach_api:test@localhost:55432/kavach}"
if need_url P09_KAVACH_API_URL; then
  deny P09-X3 "$P09_KAVACH_API_URL" "kavach_api: SELECT FROM analytics.risk_score" "SELECT 1 FROM analytics.risk_score LIMIT 1"
fi

# P09-X4
run_ok P09-X4 "playwright kavach shell (mobile-en, mobile-te, desktop-en)" "npx playwright test --config=e2e/playwright.kavach.config.ts shell"
# P09-X5
run_ok P09-X5 "verify.sh + validate.py + check-locales" \
  "bash docs/spec/ap-kavach/data-model/verify.sh && python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-locales.mjs"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P09-V-authz "authz delegation + platform-api delegation-tokens/launch/registry" \
  "npm --workspace packages/authz run test -- delegation && npm --workspace apps/platform-api run test -- delegation-tokens launch registry"
run_ok P09-V-a11y "a11y + i18n usage" "npm run test:e2e:a11y && node scripts/check-i18n-usage.mjs"
run_ok P09-V-codes "error-code closure + licences" "node scripts/check-error-codes.mjs apps/kavach-api && npm run check:licences"
mobile_first_static P09-UI apps/kavach-ui/src
citizen_bilingual P09-UI

# AM-FLAKY-TC044: the idempotency replay race is fixed — forensic TC-044 passes 20 consecutive runs (needs FORENSIC_DATABASE_URL)
run_ok P09-AM-TC044 "forensic idempotency replay (TC-044) x20, no flake" \
  "for i in \$(seq 1 20); do npm run test:forensic -- crud -t 'TC-044' >/dev/null 2>&1 || { echo \"failed on run \$i\"; exit 1; }; done"
human_note "security-review: kavach exchange needs launch + aud=kavach delegation token, server-side only; kavach-ui renders no credential form"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P09 exit-criteria met' || echo 'RED — P09 not complete') =="
exit $fail
