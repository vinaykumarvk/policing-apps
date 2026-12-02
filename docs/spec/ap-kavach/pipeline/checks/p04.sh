#!/usr/bin/env bash
# Exit-criteria for P04 — Telugu i18n infrastructure: platform-web, locale checks, fonts (FR-016 part 1).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: auto.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p04; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P04 exit-criteria =="

for f in apps/platform-web/src/i18n.ts apps/platform-web/src/locales/en.ts apps/platform-web/src/locales/te.ts \
         apps/platform-web/src/components/LanguageSwitcher.tsx scripts/check-locales.mjs scripts/check-i18n-usage.mjs \
         scripts/__tests__/check-locales.test.mjs; do need_file "$f"; done
preflight_gate P04

# P04-X1
run_ok P04-X1 "check-locales + check-i18n-usage (0 findings)" "node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"
# P04-X2
run_ok P04-X2 "check-locales negative-fixture test" "node --test scripts/__tests__/check-locales.test.mjs"
# P04-X3 (the a11y suite serves citizen/officer via `vite preview`, which needs their dist builds)
run_ok P04-X3-build "citizen + officer builds for the a11y web servers" "npm --workspace apps/citizen run build && npm --workspace apps/officer run build"
run_ok P04-X3 "a11y (0 serious/critical)" "npm run test:e2e:a11y"
# P04-X4  rg -n '@media[^{]*[0-9]+px|100vh' apps/platform-web/src -g '*.css' | wc -l == 0
expect_zero P04-X4 "px breakpoints / 100vh in apps/platform-web/src/*.css" "$(count_re '@media[^{]*[0-9]+px|100vh' '*.css' apps/platform-web/src)"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
run_ok P04-V "platform-web build" "npm --workspace apps/platform-web run build"
mobile_first_static P04-UI apps/platform-web/src
citizen_bilingual P04-UI

human_note "reviewer: LanguageSwitcher aria-pressed, >= 2.75rem targets, blocked-storage survival; no visual change to citizen/officer"
human_note "release: Telugu native review of platform-web strings (FR-016 O-1)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P04 exit-criteria met' || echo 'RED — P04 not complete') =="
exit $fail
