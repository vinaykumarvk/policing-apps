#!/usr/bin/env bash
# P3-01 Logger and redact from the chassis (D-P3-1): no logger.ts / redact.ts copy and no re-export shim in apps/*-api.
source "$(dirname "$0")/_lib.sh"
echo "== P3-01 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
node "$PIPE/checks/_chassis.mjs" copies logger,redact || fail=1
node "$PIPE/checks/_chassis.mjs" shims || fail=1
pkg_build
ws_green packages/api-core
api_green dopams forensic social-media
finish P3-01
