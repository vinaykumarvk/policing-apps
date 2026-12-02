#!/usr/bin/env bash
# Exit-criteria for P12 — Legacy approval enforcement: migration 002 + signOffAndApply wrappers + UI basis fields (FR-012-legacy).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (migration 002 makes approvals fail-closed; rollback = DROP TRIGGER (operator); R2 runtime-URL switch).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p12; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P12 exit-criteria =="

need_file packages/ai-signoff/migrations/002_ai_signoff_links.sql
need_file e2e/tests/forensic-legal-mapping-signoff.spec.ts
for a in dopams forensic social-media; do need_file "apps/$a-api/src/ai-signoff-audit.ts"; done

# P12-X1
cmp -s packages/ai-signoff/migrations/002_ai_signoff_links.sql docs/spec/ap-kavach/data-model/schema-ai-signoff-links.sql \
  && grn "P12-X1 002 byte copy of schema-ai-signoff-links.sql" || red "P12-X1 002_ai_signoff_links.sql differs / missing"
# P12-X4
n=$(grep -rnE 'INSERT INTO ai_signoff' apps packages 2>/dev/null | grep -v '/node_modules/' | grep -v '^packages/ai-signoff/' | wc -l | tr -d ' ')
expect_zero P12-X4 "INSERT INTO ai_signoff outside packages/ai-signoff" "$n"
# P12-X5  CLAUDE.md bilingual pattern: citizen stays at 0; domain UIs must not ADD matches
# (baseline 2026-12-02: dopams-ui 148, forensic-ui 23, social-media-ui 148 — pre-existing, out of FR-012 scope)
expect_zero P12-X5a "<Field label={t(...)}> in citizen" "$(count_field_label_t apps/citizen/src)"
for pair in "apps/dopams-ui/src:148" "apps/forensic-ui/src:23" "apps/social-media-ui/src:148"; do
  d="${pair%%:*}"; base="${pair##*:}"; n="$(count_field_label_t "$d")"
  if [ "$n" -le "$base" ]; then grn "P12-X5b $d: $n <= baseline $base (no new t() field labels)"; else red "P12-X5b $d: $n > baseline $base (new <Field label={t(...)}> added)"; fi
done
preflight_gate P12

# P12-X2  "TS-FR012-INT-01..04 commands above" = plan verification_commands 2..5
run_ok P12-X2 "TS-FR012-INT-01 signoff routes (package, 3 apps, kavach queue)" \
  "npm --workspace packages/ai-signoff run test -- routes && npm run test:dopams -- signoff && npm run test:forensic -- signoff && npm run test:social-media -- signoff && npm --workspace apps/kavach-api run test -- signoff-queue"
run_ok P12-X2 "TS-FR012-INT-02 delegation" \
  "npm --workspace packages/authz run test -- delegation && npm --workspace apps/platform-api run test -- delegation-tokens && npm run test:dopams -- delegation && npm run test:forensic -- delegation && npm run test:social-media -- delegation"
run_ok P12-X2 "TS-FR012-INT-03 legacy-gate + single-write-path" \
  "npm run test:dopams -- legacy-gate && npm run test:forensic -- legacy-gate && npm run test:social-media -- legacy-gate && npm --workspace packages/ai-signoff run test -- single-write-path"
run_ok P12-X2 "TS-FR012-INT-04 legal-mappings-read + subject-signoff" \
  "npm run test:dopams -- legal-mappings-read subject-signoff && npm run test:forensic -- legal-mappings-read subject-signoff && npm run test:social-media -- legal-mappings-read subject-signoff"

# P12-X3  FR-012-legacy §10 SQL invariants (committed script; env P12_PROBE_{DOPAMS,FORENSIC,SM}_URL, P12_CUTOVER)
run_ok P12-X3 "legacy SQL invariants on each domain test DB" "bash docs/spec/ap-kavach/pipeline/checks/lib/p12-legacy-invariants.sh"

# P12-X6
baseline_regression P12-X6
run_ok P12-X6 "data-model/verify.sh" "bash docs/spec/ap-kavach/data-model/verify.sh"

# Plan verification_commands (e2e, verify twice, contracts) + defaults.ui_review_criteria (machine part)
run_ok P12-V "playwright signoff-queue + forensic-legal-mapping-signoff" \
  "npx playwright test --config=e2e/playwright.kavach.config.ts signoff-queue && npx playwright test e2e/tests/forensic-legal-mapping-signoff.spec.ts"
run_ok P12-V "data-model/verify.sh second run" "bash docs/spec/ap-kavach/data-model/verify.sh"
run_ok P12-V "contracts/validate.py" "python3 docs/spec/ap-kavach/contracts/validate.py"
mobile_first_static P12-UI apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src

# ── Amendments moved into P12 (phased-plan.yaml amendments) ──
# AM-P02-B: TC-074 + TC-053 ai_output_use clause enabled (renamed from *.p12-pending.ts)
need_file packages/ai-signoff/src/__tests__/ai-output-use.db.test.ts
[ ! -e packages/ai-signoff/src/__tests__/ai-output-use.p12-pending.ts ] && grn "AM-P02-B pending file renamed" || red "AM-P02-B ai-output-use.p12-pending.ts still present"
run_ok P12-AM-P02-B "ai_output_use hidden from runtime logins (TC-074, TC-053)" "npm --workspace packages/ai-signoff run test -- ai-output-use"
# CAV-P02-D: legacy DO INSTEAD NOTHING audit rules replaced by a raising trigger in all three domain DBs
run_ok P12-CAV-P02-D "audit append-only raises for runtime logins (TC-073 strict)" "npm run test:dopams -- audit-append-only && npm run test:forensic -- audit-append-only && npm run test:social-media -- audit-append-only"
# AM-P05-M2: same-origin /api proxy + cookie-only sessions (no token in JSON body or localStorage)
run_ok P12-AM-P05-M2 "session cookie-only, token never in JSON or localStorage (Playwright)" "npx playwright test e2e/tests/session-cookie-only.spec.ts"
expect_zero P12-AM-P05-M2-src "localStorage token writes in domain UIs" "$(grep -rn 'STORAGE_TOKEN' apps/dopams-ui/src apps/forensic-ui/src apps/social-media-ui/src 2>/dev/null | grep -v __tests__ | grep -c 'setItem')"
# AM-P07-NL (part): forensic search is hierarchy-scoped
run_ok P12-AM-P07-NL "forensic search returns no out-of-scope rows" "npm run test:forensic -- search-scope"
human_note "reviewer: every §5 path is a thin wrapper over signOffAndApply; old one-click calls -> 400; SLA/OFFICER not gated"
human_note "PC-001: P06 merged first; PUBLISH keeps the step-up check ahead of the gate wrapper"
human_note "release R2 (operator): runtime-login URL switch + GRANT ai_signoff_runtime before 002; approvals paused; post-deploy verify.sh"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P12 exit-criteria met' || echo 'RED — P12 not complete') =="
exit $fail
