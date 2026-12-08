#!/usr/bin/env bash
# P1-03 Platform issuer. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-03 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file apps/platform-api/src/auth/session-store.ts 800
need_file apps/platform-api/src/auth/token-routes.ts 1500
need_file apps/platform-api/src/__tests__/token-routes.test.ts 3000
ls apps/platform-api/src/migrations/*platform_session*.sql >/dev/null 2>&1 && grn "platform_session migration present" || red "no *platform_session*.sql migration"
T=apps/platform-api/src/__tests__/token-routes.test.ts
for k in AUDIENCE_UNKNOWN AUDIENCE_NOT_ENTITLED pp_at_ SameSite HttpOnly Max-Age stepup_at Access-Control-Allow-Credentials logout; do grep -q -- "$k" "$T" && grn "token-routes test covers $k" || red "token-routes test does not cover $k"; done
grep -q "PLATFORM_APP_ORIGINS" apps/platform-api/src/auth/token-routes.ts && grn "CORS allowlist from PLATFORM_APP_ORIGINS" || red "token-routes.ts does not read PLATFORM_APP_ORIGINS"
grep -Eq "Allow-Origin['\"]?\s*[:,]\s*['\"]\*" apps/platform-api/src/auth/*.ts && red "wildcard CORS origin" || grn "no wildcard CORS origin"
grep -q "token-routes" apps/platform-api/src/auth/gateway.ts && grn "token routes wired into gateway.ts" || red "token routes not wired into gateway.ts"
if pg_up; then
  migrate_app platform platform
  for c in sid user_id created_at last_seen_at reverified_at revoked_at; do [ "$(pg_has platform platform.platform_session $c)" = 1 ] && grn "platform_session.$c" || red "platform_session.$c missing"; done
fi
ws_green apps/platform-api packages/authz
finish P1-03
