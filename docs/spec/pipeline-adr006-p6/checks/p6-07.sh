#!/usr/bin/env bash
# P6-07 Knowledge: split-corpus scope on every document path (one helper), clearance from roles, W3C trace API ->
# worker (D-P6-7, OD-2). Oracle: P6-06 rules; _scope_scan.py knowledge; migration; trace wiring and tests; API vitest,
# worker pytest; the kit CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE against the API image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_kb_common.sh"
echo "== P6-07 exit-criteria =="
oracle_guard; secret_guard
kb_guards
kb_signin_static
python3 "$PIPE/checks/_scope_scan.py" knowledge "$KB_REPO" || fail=1
b="$(ext_base "$KB_REPO")"
newmig="$(git -C "$KB_REPO" diff --name-only --diff-filter=A "$b" -- apps/api/src/migrations | xargs -I{} cat "$KB_REPO/{}" 2>/dev/null)"
grep -qi 'corpus_class' <<<"$newmig" && grep -qi 'node_path' <<<"$newmig" && grep -qiE "'reference'" <<<"$newmig" && grep -qiE "'case'" <<<"$newmig" \
  && grn "migration adds document.corpus_class (reference|case) and node_path" || red "no new migration adding corpus_class (reference|case) and node_path"
grep -qiE 'check[^;]*corpus_class[^;]*case[^;]*node_path|node_path[^;]*not null[^;]*corpus_class' <<<"$newmig" && grn "case documents require a node_path (constraint)" || red "no constraint requiring node_path for case documents"
ext_test_has "$KB_REPO" "scope helper tests (reference visible to all, case by node)" 'documentScopeClause' 'apps/api/src'
ext_test_has "$KB_REPO" "clearance-from-roles test" '[Cc]learance' 'apps/api/src' 'packages/api-core/src'
ext_has "$KB_REPO" "API writes traceparent into ingestion_job metadata" 'traceparent' 'apps/api/src/**'
ext_has "$KB_REPO" "worker continues the job's traceparent" 'traceparent' 'apps/worker/src/**'
ext_test_has "$KB_REPO" "worker trace continuation test" 'traceparent' 'apps/worker/tests'
ext_has "$KB_REPO" "API OpenTelemetry SDK" '@opentelemetry/sdk-node|NodeSDK|NodeTracerProvider' 'apps/api/src/**' 'packages/api-core/src/**'
ext_has "$KB_REPO" "X-Correlation-Id handled" '[Xx]-[Cc]orrelation-[Ii]d' 'apps/api/src/**' 'packages/api-core/src/**'
kb_typecheck; kb_api; kb_worker
docker_ok || finish P6-07
kit_controls quick
kit_install && pubsub_up || finish P6-07
build_kb || finish P6-07
manifest_check knowledge "$KB_REPO/platform-conformance.yaml"
kit_eval "kit against Knowledge: CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE" "$KB_REPO/platform-conformance.yaml" green CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-SCOPE,CF-HEALTH,CF-TRACE
finish P6-07
