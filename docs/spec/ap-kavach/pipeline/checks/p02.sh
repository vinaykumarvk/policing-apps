#!/usr/bin/env bash
# Exit-criteria for P02 — Gate DDL + DB role split for domain DBs (FR-012 mig 001/003, FR-015 WP-6, CAV-B05).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model. gate: human (role/grant + ownership tooling whose
# application to any shared/deployed DB is a DBA step; green check, then park for the security review).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p02; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P02 exit-criteria =="

for f in packages/ai-signoff/package.json packages/ai-signoff/migrations/001_ai_signoff.sql \
         packages/ai-signoff/migrations/003_runtime_grants.sql packages/ai-signoff/src/migrations.ts \
         deploy/db-roles/bootstrap.sql scripts/check-error-codes.mjs \
         apps/dopams-api/migrations-grants/grants.sql apps/forensic-api/migrations-grants/grants.sql \
         apps/social-media-api/migrations-grants/grants.sql; do need_file "$f"; done
grep -q '"check:licences"' package.json && grn "root script check:licences" || red "root package.json lacks check:licences"
preflight_gate P02

# P02-X4 (cheap first)  grants.sql = byte copy of schema-roles.sql sections "gate runtime" + "domain runtime".
#   Plan text uses sed '/gate runtime/,/kavach runtime/p' | head -n -1; that range also matches the header comment
#   (lines 10-11) and head -n -1 is GNU-only. Anchored on the section banners instead (same intended bytes).
want="$CHECK_LOG_DIR/grants.expected.sql"
sed -n '/^-- ═* gate runtime/,/^-- ═* kavach runtime/p' docs/spec/ap-kavach/data-model/schema-roles.sql | sed '$d' > "$want"
for a in dopams forensic social-media; do
  if diff -q "$want" "apps/$a-api/migrations-grants/grants.sql" >/dev/null 2>&1; then grn "P02-X4 $a grants.sql byte copy"
  else red "P02-X4 $a-api/migrations-grants/grants.sql differs from schema-roles.sql sections"; fi
done

# P02-X1  data-model/verify.sh twice
verify_twice P02-X1

# P02-X2  ai-signoff DB-level probes
run_ok P02-X2 "ai-signoff build + db tests" "npm --workspace packages/ai-signoff run build && npm --workspace packages/ai-signoff run test -- db"

# P02-X3  FR-015 TC-070..078 probes as runtime logins (committed script; env P02_PROBE_{DOPAMS,FORENSIC,SM}_URL)
run_ok P02-X3 "runtime-login destructive-statement probes" "bash docs/spec/ap-kavach/pipeline/checks/lib/p02-runtime-login-probes.sh"

# P02-X5  baseline still green
baseline_regression P02-X5

# common_verification gates the plan lists for this phase
run_ok P02-G "contracts/validate.py" "python3 docs/spec/ap-kavach/contracts/validate.py"
run_ok P02-G "error-code closure + licences" "node scripts/check-error-codes.mjs packages/ai-signoff && npm run check:licences"

human_note "security-review: runtime logins never own objects / hold TRUNCATE-TRIGGER-REFERENCES-CREATE; passwords never committed"
human_note "release (R2, operator): DBA runs deploy/db-roles/bootstrap.sql per DB; migrate jobs switch to <app>_migrator"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P02 exit-criteria met' || echo 'RED — P02 not complete') =="
exit $fail
