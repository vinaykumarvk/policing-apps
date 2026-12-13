#!/usr/bin/env bash
# P7-03 Edge and shell (D-P7-3; contract section 3): nginx OTel at the edge (SERVER span, traceparent continued or
# created, D-P2-2 ids unchanged), traceparent from the shell and the domain UIs. Oracle: static wiring; the real
# platform-web image on the P6 echo stub with Jaeger as the OTLP gRPC sink (traced) and without an endpoint (bare);
# newTraceparent() format; the shell / shared suites and UI builds.
source "$(dirname "$0")/_lib.sh"
echo "== P7-03 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
grep -rqsE 'EDGE_OTLP_GRPC_ENDPOINT' deploy/edge Dockerfile.platform-web && grn "edge reads EDGE_OTLP_GRPC_ENDPOINT" || red "deploy/edge / Dockerfile.platform-web do not use EDGE_OTLP_GRPC_ENDPOINT"
grep -rqsE 'EDGE_TRACE_SAMPLE_RATIO' deploy/edge Dockerfile.platform-web && grn "edge reads EDGE_TRACE_SAMPLE_RATIO" || red "edge lacks EDGE_TRACE_SAMPLE_RATIO"
grep -rqsE 'otel_(trace|exporter|span_attr)' deploy/edge && grn "edge config uses the nginx otel module directives" || red "no otel_* directives under deploy/edge"
need_file packages/shared/src/traceparent.ts 80
src_has "platform-session fetch sets traceparent" 'traceparent' packages/shared/src/platform-session.ts
src_has "platform-web shell API calls send traceparent" 'newTraceparent|traceparent' 'apps/platform-web/src/**'
test_has "shared tests cover newTraceparent" 'newTraceparent' 'packages/shared/src/**'
# newTraceparent(): format, non-zero ids, fresh each call
cat >"$TMPD/tp.mts" <<'EOF'
const m = await import(process.argv[2]);
const re = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/; const seen = new Set(); let bad = "";
for (let i = 0; i < 200; i++) { const v = m.newTraceparent(); const x = re.exec(v);
  if (!x || /^0+$/.test(x[1]) || /^0+$/.test(x[2])) { bad = v; break; } seen.add(v); }
if (bad || seen.size !== 200) { console.log("bad:", bad || `${seen.size} unique of 200`); process.exit(1); }
EOF
run "newTraceparent(): 00-<32 hex>-<16 hex>-01, non-zero, 200 fresh values" npx tsx "$TMPD/tp.mts" "$ROOT/packages/shared/src/traceparent.ts"
pkg_build
ws_green packages/shared apps/platform-web
for u in apps/platform-web apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui; do run "$u build" npm --workspace "$u" run -s build; done
# The real edge image: traced and bare.
docker_ok || finish P7-03
disk_guard 10 || finish P7-03
net_up || finish P7-03
a=(); for h in platform-api dopams-ui dopams-api forensic-ui forensic-api social-media-ui social-media-api kavach-ui kavach-api entity-registry-api read-models-api; do a+=(--network-alias "$h"); done
ctr_run "adr006-p7-stub-$$" --network "$DOCKER_NET" "${a[@]}" -v "$ROOT/$P6C:/o:ro" node:22-alpine node /o/_stub.mjs || finish P7-03
jaeger_up || finish P7-03
img_build adr006-p7-edge:oracle Dockerfile.platform-web . || finish P7-03
HOSTS=(-e PLATFORM_API_HOST=platform-api:8080 -e DOPAMS_UI_HOST=dopams-ui:8080 -e DOPAMS_API_HOST=dopams-api:8080 -e FORENSIC_UI_HOST=forensic-ui:8080 -e FORENSIC_API_HOST=forensic-api:8080
  -e SOCIAL_MEDIA_UI_HOST=social-media-ui:8080 -e SOCIAL_MEDIA_API_HOST=social-media-api:8080 -e KAVACH_UI_HOST=kavach-ui:8080 -e KAVACH_API_HOST=kavach-api:8080
  -e ENTITY_REGISTRY_API_HOST=entity-registry-api:8080 -e READ_MODELS_API_HOST=read-models-api:8080)
Et="adr006-p7-edge-$$"
ctr_run "$Et" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http "${HOSTS[@]}" -e EDGE_OTLP_GRPC_ENDPOINT=jaeger:4317 -e EDGE_TRACE_SAMPLE_RATIO=1.0 adr006-p7-edge:oracle
EP="$(host_port "$Et" 8080)"
if [ -n "$EP" ] && wait_http "http://127.0.0.1:$EP/" 60; then JAEGER_URL="$JAEGER_URL" node "$PIPE/checks/_edge_trace_probe.mjs" traced "http://127.0.0.1:$EP" || fail=1
else red "edge (traced) did not answer"; docker logs "$Et" 2>&1 | tail -15 | sed 's/^/       /'; fi
Eb="adr006-p7-edge-bare-$$"
ctr_run "$Eb" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http "${HOSTS[@]}" adr006-p7-edge:oracle
BP="$(host_port "$Eb" 8080)"
if [ -n "$BP" ] && wait_http "http://127.0.0.1:$BP/" 60; then node "$PIPE/checks/_edge_trace_probe.mjs" bare "http://127.0.0.1:$BP" || fail=1
else red "edge (bare) did not answer"; docker logs "$Eb" 2>&1 | tail -15 | sed 's/^/       /'; fi
finish P7-03
