#!/usr/bin/env bash
# P2-03 One-host issuer and correlation id. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P2-03 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
pkg_build
node "$PIPE/checks/_reqid.mjs" || fail=1
for a in dopams forensic social-media; do grep -q "requestIdOptions" "apps/$a-api/src/app.ts" && grep -q "registerRequestIdEcho" "apps/$a-api/src/app.ts" && grn "$a-api adopts the request id" || red "$a-api does not use requestIdOptions + registerRequestIdEcho"; done
grep -q "requestIdOptions" packages/api-core/src/app-builder.ts && grn "api-core createApp applies requestIdOptions (kavach-api)" || red "api-core createApp does not apply requestIdOptions"
assert launch
T=apps/platform-api/src/auth/token-routes.ts
grep -q "Path=/api/" "$T" && grn "token-routes sets Path=/api/<aud>/" || red "token-routes has no Path=/api/ cookie path"
grep -nE '(push|attrs).*Domain=' "$T" | grep -v '^\s*//' | grep -q . && red "token-routes still adds a Domain attribute" || grn "token-routes adds no Domain attribute"
grep -rqE "PLATFORM_COOKIE_DOMAIN" apps/platform-api/src --include=*.ts && { grep -rnE "PLATFORM_COOKIE_DOMAIN" apps/platform-api/src --include=*.ts | grep -v __tests__ | grep -qi "warn\|ignored" && grn "PLATFORM_COOKIE_DOMAIN only warned about" || red "PLATFORM_COOKIE_DOMAIN still read without the ignore warning"; } || grn "PLATFORM_COOKIE_DOMAIN no longer read"
for k in "Path=/api/dopams/" "Path=/api/social-media/" "//evil" "/social/" "/kavach/"; do grep -rqF -- "$k" apps/platform-api/src/__tests__ && grn "platform-api tests cover $k" || red "platform-api tests do not cover $k"; done
grep -rqF "//evil" apps/platform-web/src && grn "platform-web tests cover hostile return_to" || red "platform-web has no hostile return_to test"
ws_green packages/authz packages/api-core apps/platform-api apps/platform-web
api_green dopams forensic social-media kavach
finish P2-03
