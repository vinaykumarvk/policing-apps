#!/usr/bin/env bash
# Exit-criteria for P05 — Platform identity R1: EdDSA launch + delegation primitives, secret removal, MFA-only,
# direct login off (FR-015 WP-1..WP-4). The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (token switch + IQW operator step in the R1 window; mandatory security review of an auth phase).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p05; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P05 exit-criteria =="

for f in packages/authz/src/delegation.ts packages/api-core/src/auth/platform-sso.ts packages/api-core/src/auth/direct-login.ts \
         packages/api-core/src/auth/startup-guard.ts packages/api-core/src/routes/auth-config.ts \
         apps/dopams-api/src/__tests__/direct-login.test.ts apps/forensic-api/src/__tests__/direct-login.test.ts \
         apps/social-media-api/src/__tests__/direct-login.test.ts docs/reviews/fr015-requirement-driven-test-changes.md; do need_file "$f"; done
preflight_gate P05

# P05-X1  PLATFORM_SSO_SECRET gone (rg over the listed paths)
expect_zero P05-X1 "PLATFORM_SSO_SECRET references" \
  "$(count_re 'PLATFORM_SSO_SECRET' - apps/platform-api apps/dopams-api apps/forensic-api apps/social-media-api packages deploy project.config.yaml)"
# P05-X2  demo bypasses and HMAC launch signing gone
need_dir apps/platform-api/src
expect_zero P05-X2 "PLATFORM_DEMO_ALLOW_PASSWORD_ONLY|PLATFORM_DEMO_TOTP_CODE|createHmac in apps/platform-api/src" \
  "$(count_re 'PLATFORM_DEMO_ALLOW_PASSWORD_ONLY|PLATFORM_DEMO_TOTP_CODE|createHmac' - apps/platform-api/src)"
# P05-X3
run_ok P05-X3 "authz delegation + platform-api mfa/removed-demo-flags/jwks/launch" \
  "npm --workspace packages/authz run test -- delegation && npm --workspace apps/platform-api run test -- mfa removed-demo-flags jwks launch"
# P05-X4
run_ok P05-X4 "direct-login suites (3 APIs)" \
  "npm run test:dopams -- direct-login && npm run test:forensic -- direct-login && npm run test:social-media -- direct-login"
# P05-X5
baseline_regression P05-X5
# P05-X6
run_ok P05-X6 "check-locales + check-i18n-usage" "node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P05-V "contracts + licences" "python3 docs/spec/ap-kavach/contracts/validate.py && npm run check:licences"
mobile_first_static P05-UI apps/platform-web/src apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src
citizen_bilingual P05-UI

# P05-X7 is release-only and operator-run in another repo — NOT executed by this check.
human_note "P05-X7 (release, operator): cd ~/compliant-parser && python -m pytest tests/test_platform_sso.py; record in docs/reviews/"
human_note "security-review (mandatory): EdDSA only, alg/kid before verify, fragment-only tokens, no token/key in logs, fail-closed guards"
human_note "release R1: Ed25519 key as PLATFORM_TOKEN_SIGNING_KEY, demo users' TOTP enrolment, maintenance window incl. IQW"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P05 exit-criteria met' || echo 'RED — P05 not complete') =="
exit $fail
