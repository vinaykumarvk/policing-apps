#!/usr/bin/env bash
# P3-02 Auth and step-up from the chassis (D-P3-2): no middleware/auth.ts; api-core registerPlatformAuth + step-up helpers.
source "$(dirname "$0")/_lib.sh"
echo "== P3-02 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_chassis.mjs" copies auth || fail=1
node "$PIPE/checks/_chassis.mjs" auth || fail=1
pkg_build
node "$PIPE/checks/_chassis_probe.mjs" auth || fail=1
run "conformance CF-TOKEN, CF-NO-LOCAL-LOGIN enforced (dopams, forensic, social-media, kavach)" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-NO-LOCAL-LOGIN --services dopams,forensic,social-media,kavach
for t in STEP_UP_REQUIRED registerStepUpEnforcement currentStepUp; do grep -rqF "$t" packages/api-core/src/__tests__ && grn "api-core tests cover $t" || red "api-core tests do not cover $t"; done
ws_green packages/api-core
api_green dopams forensic social-media kavach
finish P3-02
