#!/usr/bin/env bash
# P7-01 api-core telemetry (D-P7-1; contract section 1): OTel SDK preload, W3C propagation, correlation id on spans and
# replies, trace ids in logs; every in-scope API adopts it. Oracle: static wiring; api-core + API suites; the
# telemetry probe under the preload (export to Jaeger, and no-exporter); the kit CF-TOKEN + CF-TRACE against the real
# read-side-api image; the conformance baseline current with CF-TRACE pass for every in-repo service.
source "$(dirname "$0")/_lib.sh"
echo "== P7-01 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
need_file packages/api-core/src/telemetry/register.ts 200
for d in sdk-node api exporter-trace-otlp-http; do
  jq -e --arg d "@opentelemetry/$d" '.dependencies[$d]' packages/api-core/package.json >/dev/null && grn "api-core depends on @opentelemetry/$d" || red "packages/api-core/package.json lacks @opentelemetry/$d"
done
src_has "api-core exports tracedFetch / currentTraceparent / telemetryLogFields" 'tracedFetch|currentTraceparent|telemetryLogFields' packages/api-core/src/index.ts
src_has "log lines carry trace_id" 'trace_id' 'packages/api-core/src/**'
src_has "X-Correlation-Id accepted and echoed" '[Xx]-[Cc]orrelation-[Ii]d' packages/api-core/src/request-id.ts
test_has "api-core tests cover traceparent continuation" 'traceparent' 'packages/api-core/src/**'
test_has "api-core tests cover the X-Correlation-Id echo" '[Xx]-[Cc]orrelation-[Ii]d' 'packages/api-core/src/**'
# Every in-scope Node API image preloads the telemetry module for the service entry.
for a in "${NODE_APIS[@]}"; do f="$(dockerfile_of "$a")"
  cmd="$(grep -E '^(CMD|ENTRYPOINT)' "$f" | tail -1)"
  grep -qE -- '--import[ =][^ "]*telemetry/register\.js' <<<"$cmd" && grn "$f: service entry runs with --import …/telemetry/register.js" || red "$f CMD does not preload telemetry/register.js: $cmd"
done
# kavach-analytics (Python)
grep -qiE '^opentelemetry-instrumentation-fastapi' services/analytics/requirements.lock 2>/dev/null || grep -qiE 'opentelemetry-instrumentation-fastapi' services/analytics/pyproject.toml \
  && grn "kavach-analytics depends on opentelemetry-instrumentation-fastapi" || red "services/analytics lacks opentelemetry-instrumentation-fastapi"
src_has "kavach-analytics instruments FastAPI" 'FastAPIInstrumentor' 'services/analytics/**'
src_has "kavach-analytics echoes X-Correlation-Id" '[Xx]-[Cc]orrelation-[Ii]d' 'services/analytics/**'
# Suites
pkg_build
ws_green packages/api-core
# Conformance baseline (outside the frozen catalogue dir): current, and CF-TRACE passes for every in-repo service.
run "conformance baseline is current (node scripts/check-platform-conformance.mjs --baseline --check)" node scripts/check-platform-conformance.mjs --baseline --check
bad="$(jq -r '[.services[] | select(.kind=="in-repo" and .results["CF-TRACE"]!="pass") | .service_id] | join(",")' docs/spec/adr006-p0/conformance-baseline.json)"
n="$(jq '[.services[] | select(.kind=="in-repo")] | length' docs/spec/adr006-p0/conformance-baseline.json)"
[ "$n" -ge 9 ] && [ -z "$bad" ] && grn "baseline: CF-TRACE pass for all $n in-repo services" || red "baseline: CF-TRACE not pass for: ${bad:-none listed} ($n in-repo rows)"

# Runtime: the probe under the preload, with and without an exporter.
docker_ok || finish P7-01
disk_guard 15 || finish P7-01
api_green platform kavach dopams forensic social-media case-fir entity-registry read-side
REG=packages/api-core/dist/telemetry/register.js
if [ -f "$REG" ]; then
  jaeger_up || finish P7-01
  if OTEL_EXPORTER_OTLP_ENDPOINT="$OTLP_HTTP_URL" OTEL_SERVICE_NAME=p7-oracle-probe JAEGER_URL="$JAEGER_URL" \
      node --import "./$REG" "$PIPE/checks/_otel_probe.mjs" export >"$TMPD/probe.out" 2>&1; then grn "telemetry probe (export): $(grep -c '^  ok' "$TMPD/probe.out") ok"
  else red "telemetry probe (export)"; grep -E 'RED|Error' "$TMPD/probe.out" | head -10 | sed 's/^/       /'; fi
  if env -u OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME=p7-oracle-probe node --import "./$REG" "$PIPE/checks/_otel_probe.mjs" noexport >"$TMPD/probe2.out" 2>&1; then grn "telemetry probe (no exporter): runs, nothing breaks"
  else red "telemetry probe (no exporter)"; grep -E 'RED|Error' "$TMPD/probe2.out" | head -10 | sed 's/^/       /'; fi
else red "$REG not built"; fi

# The real read-side-api image under the kit: CF-TOKEN and CF-TRACE (spans with the request's trace id reach the kit's
# OTLP receiver; X-Correlation-Id echoed). Then the same image without an exporter answers /health.
kit_install && pubsub_up || finish P7-01
img_build adr006-p7-read-side:oracle Dockerfile.read-side-api . || finish P7-01
pg_up || finish P7-01
psql_c -d postgres -c "CREATE DATABASE kit_read_side" >/dev/null || red "createdb kit_read_side"
mkdir -p "$TMPD/rs-scan"; echo "read-side kit run" >"$TMPD/rs-scan/README"
node "$PIPE/checks/_kit_manifest.mjs" "$TMPD/readside.yaml" "postgres://postgres:oracle@kit:$PG_PORT/kit_read_side" "$PG_BASE/kit_read_side" "$PG_CONTAINER" "$TMPD/rs-scan" adr006-p7-read-side:oracle
kit_eval "read-side-api image under the kit: CF-TOKEN, CF-TRACE" "$TMPD/readside.yaml" green CF-TOKEN,CF-TRACE
N="adr006-p7-rs-noexp-$$"
ctr_run "$N" --add-host=pg:host-gateway -p 127.0.0.1::8080 -e PORT=8080 -e NODE_ENV=test -e DATABASE_SSL=false \
  -e READSIDE_DATABASE_URL="postgres://postgres:oracle@pg:$PG_PORT/kit_read_side" -e PLATFORM_TOKEN_JWKS_URL=http://pg:1/jwks \
  -e PLATFORM_LOGIN_URL=https://platform.oracle.invalid -e ALLOWED_ORIGINS=https://platform.oracle.invalid -e OTEL_SERVICE_NAME=read-side-api adr006-p7-read-side:oracle
P="$(host_port "$N" 8080)"
if [ -n "$P" ] && wait_http "http://127.0.0.1:$P/health" 90; then
  h="$(curl -s -D - -o /dev/null -H 'X-Correlation-Id: kitcorr-0123456789abcdef01234567' "http://127.0.0.1:$P/health")"
  grep -qi '^x-correlation-id: kitcorr-0123456789abcdef01234567' <<<"$h" && grn "image without an exporter: /health answers and echoes X-Correlation-Id" || red "image without an exporter: no X-Correlation-Id echo on /health"
else red "read-side-api image without OTEL_EXPORTER_OTLP_ENDPOINT did not answer /health"; docker logs "$N" 2>&1 | tail -15 | sed 's/^/       /'; fi
finish P7-01
