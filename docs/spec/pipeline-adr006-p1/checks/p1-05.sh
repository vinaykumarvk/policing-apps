#!/usr/bin/env bash
# P1-05 Cut over dopams, forensic and social-media APIs. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-05 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
for a in dopams forensic social-media; do need_absent "apps/$a-api/src/auth.ts"; done
assert forbidden dopams forensic social-media
for a in dopams forensic social-media; do
  grep -rq "createPlatformTokenAuth" "apps/$a-api/src" && grn "$a-api uses createPlatformTokenAuth" || red "$a-api does not use createPlatformTokenAuth"
  grep -rqE "audience:\s*['\"]$a['\"]" "apps/$a-api/src" && grn "$a-api audience '$a'" || red "$a-api audience '$a' not set"
  grep -rlE "/api/v1/auth/(login|platform-sso)" "apps/$a-api/src/__tests__" 2>/dev/null | xargs grep -lE "404" >/dev/null 2>&1 && grn "$a-api test asserts removed login routes 404" || red "$a-api has no test asserting /auth/login or /auth/platform-sso -> 404"
done
grep -rq "STEP_UP_REQUIRED" apps/forensic-api/src && grep -rq "stepupAt" apps/forensic-api/src && grn "forensic step-up uses token claim" || red "forensic step-up not on stepupAt / STEP_UP_REQUIRED"
# D-P1-7: among the domain's new migrations, the ones that drop nothing must be exactly one, relaxing password_hash.
for a in dopams forensic social-media; do
  nm=""; for m in $(changed "apps/$a-api/migrations" | grep '\.sql$'); do grep -qiE "DROP (TABLE|COLUMN)" "$m" || nm="$nm $m"; done
  n="$(echo $nm | wc -w | tr -d ' ')"
  if [ "$n" = 1 ] && grep -qiE "ALTER COLUMN +password_hash +DROP NOT NULL" $nm; then grn "$a: one D-P1-7 migration relaxing password_hash ($nm)"; else red "$a: expected exactly one new non-dropping migration relaxing password_hash NOT NULL (found $n:$nm)"; fi
done
ws_green packages/api-core
api_green dopams forensic social-media
finish P1-05
