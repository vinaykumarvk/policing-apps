#!/usr/bin/env bash
# Exit-criteria for P01 — Green test baseline (FR-001). The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# Exits 0 (GREEN) only if every check passes. gate: human (UI smoke sign-off Q-1 before exit; release hold C-2).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p01; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P01 exit-criteria =="

# 0) files_expected (cheap preflight)
need_file packages/api-core/src/migrations/runner.ts
need_file apps/dopams-api/migrations/066_schema_drift_repair.sql
need_file apps/social-media-api/migrations/068_shared_schema_reconcile.sql
need_file apps/forensic-api/src/routes/alert-rule.routes.ts
need_glob 'docs/reviews/fr-001-test-corrections-*.md'
preflight_gate P01

# P01-X1  fr001-verify.sh, extracted VERBATIM from lld/FR-001-tests.md §5.2 (expect "RESULT: N passed, 0 failed")
run_ok P01-X1 "fr001-verify.sh (fresh PG16, migrate x2, seed x2, invariants, suites 0 failed/0 skipped)" \
  "ROOT=\$PWD bash docs/spec/ap-kavach/pipeline/checks/lib/fr001-verify.sh"
grep -qE '^RESULT: [0-9]+ passed, 0 failed' "$CHECK_LOG_DIR/P01-X1.log" 2>/dev/null \
  && grn "P01-X1 last line reports 0 failed" || red "P01-X1 RESULT line missing or failures > 0"

# P01-X2  TS-FR001-INT-01 (DB_READY asserted by the suites' globalSetup)
baseline_regression P01-X2

# P01-X3  data-model/verify.sh twice, 0 failed both runs
verify_twice P01-X3

# P01-X4  contracts
run_ok P01-X4 "contracts/validate.py" "python3 docs/spec/ap-kavach/contracts/validate.py"

# P01-X5  correction record exists (above) and 0 deleted test files vs main
#   plan text: git diff --stat main -- 'apps/*/src/__tests__' | grep -c deleted  (diff --stat never prints "deleted";
#   the equivalent, exact form is --diff-filter=D)
deleted=$(git diff --diff-filter=D --name-only main -- 'apps/*/src/__tests__' 2>/dev/null | wc -l | tr -d ' ')
expect_zero P01-X5 "test files deleted vs main under apps/*/src/__tests__" "$deleted"

# Not machine-decidable (driver parks at gate: human):
human_note "Q-1 UI smoke pass of dopams-ui, forensic-ui, social-media-ui create/edit forms under strict AJV"
human_note "Q-2 the 5 oracle corrections are exactly those recorded; every failure maps to an FR-001 §3 FX/TX entry"
human_note "C-2 release hold recorded in the PR description: forensic-api not deployed from this branch until P06 exits"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P01 exit-criteria met' || echo 'RED — P01 not complete') =="
exit $fail
