#!/usr/bin/env bash
# P6-05 IQW: transactional outbox + relay publishing audit.event.v1 on Pub/Sub; KIS on its own database only; GitHub
# Actions running pytest and the vendored kit (D-P6-5). Oracle: earlier IQW rules; vendored kit = the monorepo kit;
# workflow steps; KIS refusal; the FULL kit (all 8 CF) against the IQW image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_iqw_common.sh"
echo "== P6-05 exit-criteria =="
oracle_guard; secret_guard
iqw_guards
iqw_signin_static
python3 "$PIPE/checks/_scope_scan.py" iqw "$IQW_REPO" >/dev/null || red "scope scan RED (P6-04 rule)"
ext_has "$IQW_REPO" "outbox table migration" 'event_outbox' 'migrations.py'
ext_has "$IQW_REPO" "audit.event.v1 produced" 'audit\.event\.v1' '*.py' 'events/**'
ext_has "$IQW_REPO" "Pub/Sub relay" 'google\.cloud\.pubsub|pubsub_v1|PUBSUB_EMULATOR_HOST' '*.py' 'events/**'
grep -qiE '^google-cloud-pubsub' "$IQW_REPO/requirements.txt" && grn "google-cloud-pubsub in requirements.txt" || red "requirements.txt lacks google-cloud-pubsub"
ext_test_has "$IQW_REPO" "outbox/relay tests" 'event_outbox|outbox' 'tests'
K="$IQW_REPO/services/knowledge-intelligence-service/src"
if grep -rqE "KIS_DATABASE_URL" "$K" && ! grep -rqE "[\"']DATABASE_URL[\"']" "$K"; then grn "KIS reads only KIS_DATABASE_URL (no DATABASE_URL fallback)"; else red "KIS still references DATABASE_URL or lacks KIS_DATABASE_URL"; fi
ext_test_has "$IQW_REPO" "KIS refuses to start without KIS_DATABASE_URL (test)" 'KIS_DATABASE_URL' 'services/knowledge-intelligence-service/tests'
# vendored kit = monorepo kit (R-P6-5)
V="$IQW_REPO/.platform-conformance"
[ -f "$V/SHA256SUMS" ] && ( cd "$V" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) && grn "vendored kit SHA256SUMS verifies" || red "vendored kit missing or SHA256SUMS fails"
mkdir -p "$TMPD/fresh" && node scripts/vendor-conformance-kit.mjs "$TMPD/fresh" >/dev/null 2>&1 && diff -r "$TMPD/fresh/.platform-conformance" "$V" >/dev/null 2>&1 \
  && grn "vendored kit is byte-identical to the monorepo kit (VERSION $(cat "$V/VERSION" 2>/dev/null))" || red "vendored kit differs from a fresh vendor of tools/platform-conformance-kit"
W="$IQW_REPO/.github/workflows/ci.yml"
need_file "$W"
python3 - "$W" <<'PY' && grn "ci.yml: push + pull_request; pytest; image build; emulator; vendored kit run" || red "ci.yml lacks a required step (see above)"
import sys, yaml
w = yaml.safe_load(open(sys.argv[1])); t = open(sys.argv[1]).read(); on = w.get(True, w.get("on")) or {}
need = {"trigger push": "push" in on, "trigger pull_request": "pull_request" in on, "pytest": "pytest" in t,
        "docker build": "docker build" in t, "pubsub emulator": "emulators pubsub" in t or "pubsub-emulator" in t or "PUBSUB_EMULATOR_HOST" in t,
        "kit deps": "cd .platform-conformance && npm ci" in t or "working-directory: .platform-conformance" in t,
        "kit run": ".platform-conformance/run.mjs --manifest platform-conformance.yaml" in t, "SERVICE_IMAGE": "SERVICE_IMAGE" in t,
        "KIT_BIND 0.0.0.0": "KIT_BIND" in t}
bad = [k for k, v in need.items() if not v]
for k in bad: print(f"       ci.yml missing: {k}")
sys.exit(1 if bad else 0)
PY
iqw_pytest
docker_ok || finish P6-05
kit_controls quick
kit_install && pubsub_up || finish P6-05
build_iqw || finish P6-05
manifest_check iqw "$IQW_REPO/platform-conformance.yaml"
kit_eval "kit against IQW: all 8 CF" "$IQW_REPO/platform-conformance.yaml" green
finish P6-05
