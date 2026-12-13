#!/usr/bin/env bash
# P7-08 Per-service CI/CD (D-P7-8; contract section 8): reusable CI and CD workflows, one caller per deployable with
# path filters, the generator with --check, the decoy deploy workflow removed. Oracle: _workflows_check.mjs; actionlint;
# generator drift; generator tests; the CI steps run locally for platform-api and dopams-api (same commands).
source "$(dirname "$0")/_lib.sh"
echo "== P7-08 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
need_file scripts/gen-service-workflows.mjs 300
ls scripts/__tests__/*gen-service-workflows* >/dev/null 2>&1 && run "generator tests" node --test scripts/__tests__/*gen-service-workflows* || red "no scripts/__tests__ test for gen-service-workflows"
run "generator --check: committed workflows equal its output" node scripts/gen-service-workflows.mjs --check
node "$PIPE/checks/_workflows_check.mjs" >"$TMPD/wf.out" 2>&1 && grn "workflows check: $(grep -c '^  ok' "$TMPD/wf.out") ok" || { red "workflows check"; grep RED "$TMPD/wf.out" | head -25 | sed 's/^/       /'; }
# The local equivalent of _service-ci.yml for two services (the workflow's own steps are checked above).
pkg_build
docker_ok || finish P7-08
disk_guard 10 || finish P7-08
api_green platform dopams
if actionlint_repo >"$TMPD/al.out" 2>&1; then grn "actionlint clean ($ACTIONLINT_IMAGE)"; else red "actionlint"; head -20 "$TMPD/al.out" | sed 's/^/       /'; fi
disk_guard 10 || finish P7-08
img_build adr006-p7-platform-api:oracle Dockerfile.platform-api .
img_build adr006-p7-dopams-api:oracle Dockerfile.dopams-api .
finish P7-08
