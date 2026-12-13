#!/usr/bin/env bash
# P7-05 Service-to-service auth on Cloud Run (D-P7-5; contract section 5): createInternalCallerGuard, the receivers
# guard delegation requests from kavach-api, kavach-api's clients send a Google ID token in X-Serverless-Authorization
# through tracedFetch, deploy/manifests/callers.json covers every registered service-to-service edge. Oracle: static
# wiring; _guard_probe.mjs against the built api-core; suites.
source "$(dirname "$0")/_lib.sh"
echo "== P7-05 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
need_file packages/api-core/src/auth/internal-auth.ts 300
need_file deploy/manifests/callers.json 100
for a in dopams-api forensic-api social-media-api platform-api; do
  src_has "$a applies createInternalCallerGuard for kavach-api" 'createInternalCallerGuard' "apps/$a/src/**"
done
for a in dopams-api forensic-api social-media-api; do
  [ -n "$(src_grep 'createInternalCallerGuard' "apps/$a/src/**" | head -1)" ] && [ -n "$(src_grep "['\"]kavach-api['\"]" "apps/$a/src/**" | head -1)" ] \
    && grn "$a: guard lists caller kavach-api" || red "$a: no guard naming caller 'kavach-api'"
done
src_has "kavach-api sends X-Serverless-Authorization" '[Xx]-[Ss]erverless-[Aa]uthorization' 'apps/kavach-api/src/**'
src_has "kavach-api mints Google ID tokens" 'getIdTokenClient|fetchIdToken|idTokenProvider|IdTokenClient' 'apps/kavach-api/src/**'
src_has "kavach-api outbound calls go through tracedFetch" 'tracedFetch' 'apps/kavach-api/src/**'
src_has "push / sweep keep INTERNAL_OIDC_ALLOWED_EMAILS" 'INTERNAL_OIDC_ALLOWED_EMAILS' packages/api-core/src/events/pubsub-push.ts
test_has "kavach tests cover the ID-token header" '[Xx]-[Ss]erverless-[Aa]uthorization' 'apps/kavach-api/src/**'
test_has "receiver tests cover the guard on delegation requests" 'INTERNAL_CALLER' 'apps/dopams-api/src/**' 'apps/forensic-api/src/**' 'apps/social-media-api/src/**'
pkg_build
ws_green packages/api-core
node "$PIPE/checks/_guard_probe.mjs" guard || fail=1
node "$PIPE/checks/_guard_probe.mjs" callers || fail=1
docker_ok || finish P7-05
disk_guard 10 || finish P7-05
api_green platform kavach dopams forensic social-media
finish P7-05
