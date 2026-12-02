#!/usr/bin/env bash
# Exit-criteria for P06 — Forensic report-publish step-up (FR-015 WP-5); lifts the PC-001 release hold.
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: human (lifting release hold C-2 is a human call).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p06; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P06 exit-criteria =="

need_file apps/platform-web/src/components/ReverifyDialog.tsx
# P06-X5 (cheap first)  publish route consumes a step-up session
need_file apps/forensic-api/src/routes/report.routes.ts
n=$(count_re 'stepup_session' - apps/forensic-api/src/routes/report.routes.ts)
[ "$n" -ge 1 ] && grn "P06-X5 stepup_session referenced in report.routes.ts ($n)" || red "P06-X5 stepup_session not referenced in report.routes.ts"
preflight_gate P06

# P06-X1
run_ok P06-X1 "platform-api reverify/launch + forensic stepup/report-publish" \
  "npm --workspace apps/platform-api run test -- reverify launch && npm run test:forensic -- stepup report-publish"
# P06-X2
run_ok P06-X2 "forensic suite (FR-001 report-publish tests still green)" "npm run test:forensic"
# P06-X3
run_ok P06-X3 "playwright step-up" "npx playwright test e2e/tests --grep 'step-up'"
# P06-X4
run_ok P06-X4 "check-locales + check-i18n-usage" "node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs"

# Plan verification_commands + defaults.ui_review_criteria (machine part)
baseline_regression P06-V
mobile_first_static P06-UI apps/platform-web/src apps/forensic-ui/src
citizen_bilingual P06-UI

human_note "C-2: release hold on forensic-api may be lifted only when X1 and X5 pass — human decision at this gate"
human_note "security-review: step-up only for forensic + report_publish; single-use row consumed in the publish txn; ReverifyDialog bottom sheet"
human_note "release: confirm per-user 15-min step-up row is acceptable (FR-015 O-7)"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P06 exit-criteria met' || echo 'RED — P06 not complete') =="
exit $fail
