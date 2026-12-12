#!/usr/bin/env bash
# P6-03 IQW: platform token only, every local sign-in path removed, users as profiles, UI under /iqw/ (D-P6-3, OD-1).
# Oracle: guards on the work branch; static removal checks; IQW pytest (tests/ + KIS); the kit's controls; the kit
# CF-TOKEN and CF-NO-LOCAL-LOGIN against the oracle-built IQW image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_iqw_common.sh"
echo "== P6-03 exit-criteria =="
oracle_guard; secret_guard
iqw_guards
iqw_signin_static
need_file "$IQW_REPO/platform-conformance.yaml"
iqw_pytest
docker_ok || finish P6-03
kit_controls quick
kit_install && pubsub_up || finish P6-03
build_iqw || finish P6-03
manifest_check iqw "$IQW_REPO/platform-conformance.yaml"
kit_eval "kit against IQW: CF-TOKEN, CF-NO-LOCAL-LOGIN" "$IQW_REPO/platform-conformance.yaml" green CF-TOKEN,CF-NO-LOCAL-LOGIN
finish P6-03
