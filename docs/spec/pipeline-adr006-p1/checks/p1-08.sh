#!/usr/bin/env bash
# P1-08 Cross-service SSO contract test and conformance enforcement. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-08 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
T=apps/platform-api/src/__tests__/sso-cross-domain.test.ts
need_file "$T" 3000
for a in dopams forensic social-media kavach; do grep -q "\"$a\"\|'$a'" "$T" && grn "contract test covers $a" || red "contract test does not cover $a"; done
grep -q "logout" "$T" && grn "contract test covers logout" || red "contract test does not cover logout"
run "platform-api vitest: sso-cross-domain" npm --workspace apps/platform-api run -s test -- sso-cross-domain
run "node --test scripts/__tests__" sh -c 'node --test scripts/__tests__/*.test.mjs'
run "enforce CF-TOKEN on the four domains" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN --services dopams,forensic,social-media,kavach
# Operator decision B-P1-08-1 (b), 2026-12-09: CF-NO-LOCAL-LOGIN is enforced on the four domains in P1-09, after the drop
# migrations exist. Here the only evidence it may still cite is the session-table migrations that P1-09 drops.
node scripts/check-platform-conformance.mjs --enforce CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach >"$TMPD/nll" 2>&1
nll_bad="$(grep '^FAIL ' "$TMPD/nll" | grep -vE '^FAIL [a-z-]+ CF-NO-LOCAL-LOGIN: Mints its own session tokens or migrates a session / token-revocation table\. \[(apps/[a-z-]+-api/migrations/[^];]+\.sql:[0-9]+(; )?)+\]$')"
grep -qE '^(ok|FAIL) ' "$TMPD/nll" && [ -z "$nll_bad" ] && grn "CF-NO-LOCAL-LOGIN: only session-table migrations remain (dropped in P1-09)" || { red "CF-NO-LOCAL-LOGIN has evidence other than session-table migrations"; echo "$nll_bad" | head -5 | sed 's/^/       /'; }
run "report mode still exits 0" sh -c 'node scripts/check-platform-conformance.mjs >/dev/null'
run "baseline regenerated (--baseline --check)" node scripts/check-platform-conformance.mjs --baseline --check
# Negative control on a scratch copy: re-add a local login route to dopams -> enforce must exit 1.
S="$TMPD/neg"; mkdir -p "$S"
rsync -a --exclude node_modules --exclude dist --exclude .git ./ "$S/" 2>/dev/null
# Until P1-09 the copy still migrates dopams' session tables; a scratch-only drop migration lets the control pass on code.
printf -- '-- scratch control only\nDROP TABLE IF EXISTS auth_token_denylist;\nDROP TABLE IF EXISTS auth_session_activity;\n' > "$S/apps/dopams-api/migrations/999_scratch_control_drop.sql"
node scripts/check-platform-conformance.mjs --root "$S" --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams >"$TMPD/ctl" 2>&1 && grn "control: unmodified copy (+ scratch drop) passes" || { red "control: unmodified copy fails enforce"; grep FAIL "$TMPD/ctl" | head -3 | sed 's/^/       /'; }
printf '\nexport function __neg(app: any) { app.post("/api/v1/auth/login", async () => ({})); }\nexport const __s = process.env.JWT_SECRET;\n' >> "$S/apps/dopams-api/src/app.ts"
node scripts/check-platform-conformance.mjs --root "$S" --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams >/dev/null 2>&1 && red "negative: local login re-added but enforce exit 0" || grn "negative: local login re-added -> enforce exit 1"
grep -q -- "--enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach" .github/workflows/ci.yml && grn "CI runs the enforce step" || red "CI does not run the enforce step"
ws_green apps/platform-api
finish P1-08
