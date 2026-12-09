#!/usr/bin/env bash
# P1-04 Shared domain verifier in api-core. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-04 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file packages/api-core/src/auth/platform-token-auth.ts 2000
need_file packages/api-core/src/__tests__/platform-token-auth.test.ts 2500
grep -q "platform-token-auth" packages/api-core/src/index.ts && grn "exported from api-core index" || red "createPlatformTokenAuth not exported from api-core index"
grep -Eq "SignJWT|setCookie|setAuthCookie" packages/api-core/src/auth/platform-token-auth.ts && red "verifier mints or sets cookies" || grn "verifier neither mints nor sets cookies"
run "oracle token vectors: middleware" npx tsx "$PIPE/checks/_tokens.ts" middleware
ws_green packages/authz packages/api-core
finish P1-04
