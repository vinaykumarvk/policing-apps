#!/usr/bin/env bash
# P6-06 Knowledge: platform token only, local sign-in removed, users as profiles, web under /knowledge/ (D-P6-6, OD-1).
# Oracle: guards; static removal checks; typecheck, API vitest, web build; the kit's controls; the kit CF-TOKEN and
# CF-NO-LOCAL-LOGIN against the oracle-built API image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_kb_common.sh"
echo "== P6-06 exit-criteria =="
oracle_guard; secret_guard
kb_guards
kb_signin_static
need_file "$KB_REPO/platform-conformance.yaml"
kb_typecheck; kb_api; kb_web
docker_ok || finish P6-06
kit_controls quick
kit_install && pubsub_up || finish P6-06
build_kb || finish P6-06
manifest_check knowledge "$KB_REPO/platform-conformance.yaml"
kit_eval "kit against Knowledge: CF-TOKEN, CF-NO-LOCAL-LOGIN" "$KB_REPO/platform-conformance.yaml" green CF-TOKEN,CF-NO-LOCAL-LOGIN
finish P6-06
