#!/usr/bin/env bash
# P6-08 Knowledge: audit.event.v1 from API and worker through an outbox; stale cross-DB scripts removed; GitHub Actions
# with Vitest, worker pytest and the vendored kit (D-P6-8). Oracle: earlier rules; vendored kit = monorepo kit; workflow
# steps; the FULL kit (all 8 CF) against the API image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_kb_common.sh"
echo "== P6-08 exit-criteria =="
oracle_guard; secret_guard
kb_guards
kb_signin_static
python3 "$PIPE/checks/_scope_scan.py" knowledge "$KB_REPO" >/dev/null || red "scope scan RED (P6-07 rule)"
ls "$KB_REPO"/scripts/setup-*cloudrun*.sh >/dev/null 2>&1 && red "scripts/setup-*cloudrun*.sh still present" || grn "stale cross-DB setup scripts removed"
b="$(ext_base "$KB_REPO")"
git -C "$KB_REPO" diff --name-only --diff-filter=A "$b" -- apps/api/src/migrations | xargs -I{} cat "$KB_REPO/{}" 2>/dev/null | grep -qi 'event_outbox' && grn "outbox migration" || red "no new migration creating event_outbox"
ext_has "$KB_REPO" "API produces audit.event.v1" 'audit\.event\.v1' 'apps/api/src/**' 'packages/api-core/src/**'
ext_has "$KB_REPO" "worker produces audit.event.v1 (ingestion, deletion)" 'audit\.event\.v1' 'apps/worker/src/**'
ext_test_has "$KB_REPO" "API outbox/audit tests" 'event_outbox|audit\.event\.v1' 'apps/api/src' 'packages/api-core/src'
ext_test_has "$KB_REPO" "worker audit tests" 'audit\.event\.v1|event_outbox' 'apps/worker/tests'
V="$KB_REPO/.platform-conformance"
[ -f "$V/SHA256SUMS" ] && ( cd "$V" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) && grn "vendored kit SHA256SUMS verifies" || red "vendored kit missing or SHA256SUMS fails"
mkdir -p "$TMPD/fresh" && node scripts/vendor-conformance-kit.mjs "$TMPD/fresh" >/dev/null 2>&1 && diff -r "$TMPD/fresh/.platform-conformance" "$V" >/dev/null 2>&1 \
  && grn "vendored kit is byte-identical to the monorepo kit" || red "vendored kit differs from a fresh vendor of tools/platform-conformance-kit"
W="$KB_REPO/.github/workflows/ci.yml"
need_file "$W"
python3 - "$W" <<'PY' && grn "ci.yml: push + pull_request; vitest; worker pytest; web build; image build; emulator; vendored kit run" || red "ci.yml lacks a required step (see above)"
import sys, yaml
w = yaml.safe_load(open(sys.argv[1])); t = open(sys.argv[1]).read(); on = w.get(True, w.get("on")) or {}
need = {"trigger push": "push" in on, "trigger pull_request": "pull_request" in on, "vitest": "vitest" in t or "run test" in t,
        "worker pytest": "pytest" in t, "web build": "build:web" in t or "apps/web run build" in t,
        "docker build Dockerfile.api": "Dockerfile.api" in t, "pubsub emulator": "emulators pubsub" in t or "PUBSUB_EMULATOR_HOST" in t,
        "kit deps": "cd .platform-conformance && npm ci" in t or "working-directory: .platform-conformance" in t,
        "kit run": ".platform-conformance/run.mjs --manifest platform-conformance.yaml" in t, "SERVICE_IMAGE": "SERVICE_IMAGE" in t,
        "KIT_BIND": "KIT_BIND" in t}
bad = [k for k, v in need.items() if not v]
for k in bad: print(f"       ci.yml missing: {k}")
sys.exit(1 if bad else 0)
PY
kb_typecheck; kb_api; kb_worker; kb_web
docker_ok || finish P6-08
kit_controls quick
kit_install && pubsub_up || finish P6-08
build_kb || finish P6-08
manifest_check knowledge "$KB_REPO/platform-conformance.yaml"
kit_eval "kit against Knowledge: all 8 CF" "$KB_REPO/platform-conformance.yaml" green
finish P6-08
