#!/usr/bin/env bash
# P1-06 Cut over kavach API. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-06 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_absent apps/kavach-api/src/auth/revocation-store.ts
need_absent apps/kavach-api/src/auth/sso-nonce.ts
assert forbidden kavach
grep -rq "createPlatformTokenAuth" apps/kavach-api/src && grn "kavach-api uses createPlatformTokenAuth" || red "kavach-api does not use createPlatformTokenAuth"
grep -rq "DELEGATION_TOKEN_AUDIENCE" apps/kavach-api/src && grn "ai-outputs delegation refusal kept (TS-FR012-INT-02)" || red "DELEGATION_TOKEN_AUDIENCE handling removed"
for f in assertWithinScope requireScope; do grep -rq "$f" apps/kavach-api/src/routes && grn "routes still enforce $f" || red "$f no longer used by kavach routes"; done
[ -z "$(git diff --name-only --diff-filter=D "$BASE" -- 'apps/kavach-api/src/__tests__/*scope*')" ] && grn "no kavach scope test deleted" || red "kavach scope tests deleted"
run "conformance CF-SCOPE still pass for kavach" sh -c 'node scripts/check-platform-conformance.mjs --baseline | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const b=JSON.parse(s);const k=b.services.find(x=>x.service_id===\"kavach\");process.exit(k&&k.results[\"CF-SCOPE\"]===\"pass\"?0:1)})"'
ws_green packages/api-core
api_green kavach
finish P1-06
