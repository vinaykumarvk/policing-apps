#!/usr/bin/env bash
# P1-07 UIs sign in only through platform-web; launch exchange retired. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-07 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
for u in dopams-ui forensic-ui social-media-ui; do need_absent "apps/$u/src/Login.tsx"; done
assert ui dopams-ui forensic-ui social-media-ui kavach-ui
assert dead
for u in dopams-ui forensic-ui social-media-ui kavach-ui; do
  grep -rq "return_to" "apps/$u/src" && grn "$u redirects to platform login with return_to" || red "$u has no return_to redirect"
  grep -rq "/api/v1/platform/auth/token" "apps/$u/src" && grn "$u refreshes via the platform token endpoint" || red "$u does not call /api/v1/platform/auth/token"
  grep -rqE "TOKEN_EXPIRED" "apps/$u/src" && grn "$u handles TOKEN_EXPIRED" || red "$u ignores TOKEN_EXPIRED"
done
grep -rq "return_to" apps/platform-web/src && grn "platform-web honours return_to" || red "platform-web ignores return_to"
grep -rqE "launch\+jwt|mintLaunchToken" apps/platform-api/src --include=*.ts --exclude-dir=__tests__ && red "platform-api still mints launch tokens" || grn "platform-api mints no launch tokens"
assert forbidden dopams forensic social-media kavach
ws_green packages/authz packages/api-core apps/platform-api apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui apps/platform-web
api_green dopams forensic social-media kavach
ws_build apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui apps/platform-web
for u in dopams-ui forensic-ui social-media-ui kavach-ui; do
  d="apps/$u/dist"; [ -d "$d" ] || { red "$u build output $d missing"; continue; }
  grep -rqE "type:\"password\"|type=\"password\"|\"current-password\"" "$d" && red "$u bundle contains a password input" || grn "$u bundle has no password input"
done
finish P1-07
