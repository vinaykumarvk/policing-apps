#!/usr/bin/env bash
# P4-05 HTTP gate (D-P4-5): every *_URL env read registered with a matching used_by; only delegated commands write.
# Oracle: the independent scan _urlenv.mjs, the repo checker, its tests, and negative fixtures the checker must reject.
source "$(dirname "$0")/_lib.sh"
echo "== P4-05 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_urlenv.mjs" || fail=1
run "scripts/check-platform-catalogue.mjs green" node scripts/check-platform-catalogue.mjs
run "checker tests" node --test scripts/__tests__/check-platform-catalogue.test.mjs
for t in delegated-command used_by ALLOWLIST_STALE optUrl 'need\('; do grep -qE "$t" scripts/__tests__/check-platform-catalogue.test.mjs && grn "checker tests cover $t" || red "checker tests do not mention $t"; done
grep -qE 'check-platform-catalogue\.mjs|npm run check:platform-catalogue' .github/workflows/ci.yml && grn "CI runs the catalogue checker" || red "CI does not run scripts/check-platform-catalogue.mjs"
# Negative fixtures: each must turn the repo checker RED with the named code; removed again afterwards.
NEG=apps/kavach-api/src/__oracle_p4_05_tmp.ts
neg(){ local label="$1" code="$2" body="$3"; printf '%s\n' "$body" > "$NEG"
  node scripts/check-platform-catalogue.mjs >"$TMPD/neg" 2>&1; local rc=$?; rm -f "$NEG"
  if [ $rc -ne 0 ] && grep -q "$code" "$TMPD/neg"; then grn "checker rejects $label ($code)"; else red "checker accepted $label (rc=$rc; want $code)"; tail -3 "$TMPD/neg" | sed 's/^/       /'; fi; }
trap 'rm -f "$NEG"; cleanup' EXIT
neg "process.env read" UNLISTED_HTTP_ENV 'export const u = process.env.ORACLE_PROBE_API_URL;'
neg "env[\"X\"] read" UNLISTED_HTTP_ENV 'export const f = (env: Record<string,string>) => env["ORACLE_PROBE_BASE_URL"];'
neg "optUrl(env, X) helper" UNLISTED_HTTP_ENV 'declare function optUrl(e: unknown, n: string): string; export const g = (env: unknown) => optUrl(env, "ORACLE_PROBE_SVC_URL");'
neg "need(X) helper" UNLISTED_HTTP_ENV 'declare function need(n: string): string; export const h = need("ORACLE_PROBE_HOOK_URL");'
neg "ANALYTICS-style read in an unlisted file" UNLISTED_HTTP_ENV 'export const a = process.env.ANALYTICS_URL;'
neg "delegated-command env read outside its used_by" UNLISTED_HTTP_ENV 'export const d = process.env.DOPAMS_API_URL;'
run "checker green again after the fixtures" node scripts/check-platform-catalogue.mjs
finish P4-05
