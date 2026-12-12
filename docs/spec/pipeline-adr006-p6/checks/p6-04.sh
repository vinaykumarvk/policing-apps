#!/usr/bin/env bash
# P6-04 IQW: token scope on every query through scope.py; /health liveness and /ready; W3C trace and correlation id
# (D-P6-4). Oracle: P6-03 rules still hold; _scope_scan.py iqw; mapping file; OTel wiring; tests; the kit CF-TOKEN,
# CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE against the IQW image.
source "$(dirname "$0")/_lib.sh"; source "$(dirname "$0")/_iqw_common.sh"
echo "== P6-04 exit-criteria =="
oracle_guard; secret_guard
iqw_guards
iqw_signin_static
python3 "$PIPE/checks/_scope_scan.py" iqw "$IQW_REPO" || fail=1
f="$IQW_REPO/data/iqw-station-nodes.json"
python3 -c 'import json,sys,re;d=json.load(open(sys.argv[1]));m=d.get("stations",d) if isinstance(d,dict) else None
assert isinstance(m,dict) and m, "object of station id -> node path"
assert all(isinstance(v,str) and re.match(r"^ap(\.[A-Za-z0-9_-]+)*$",v) for v in m.values()), "every value an ap.* node path"' "$f" 2>"$TMPD/map.err" \
  && grn "data/iqw-station-nodes.json maps stations to ap.* node paths" || red "data/iqw-station-nodes.json: $(tail -1 "$TMPD/map.err")"
grep -qE '^COPY .*data' "$IQW_REPO/Dockerfile" && grn "image carries data/" || red "Dockerfile does not COPY data/"
ext_has "$IQW_REPO" "police_station node_path migration" 'node_path' 'migrations.py'
ext_test_has "$IQW_REPO" "Zone_Officer with no ids is denied (fail-open removed)" 'Zone_Officer' 'tests'
ext_test_has "$IQW_REPO" "scope helper tests" 'is_within_scope|scope_clause' 'tests'
ext_lacks "$IQW_REPO" "no empty-jurisdiction fail-open" 'if not (jurisdiction_ids|user\.jurisdiction_ids)\s*:\s*(return|pass)' '*.py'
grep -qiE '^opentelemetry-instrumentation-fastapi' "$IQW_REPO/requirements.txt" && grep -qiE '^opentelemetry-instrumentation-httpx' "$IQW_REPO/requirements.txt" \
  && grep -qiE '^opentelemetry-exporter-otlp' "$IQW_REPO/requirements.txt" && grn "OTel fastapi, httpx and OTLP exporter in requirements.txt" || red "requirements.txt lacks opentelemetry-instrumentation-fastapi / -httpx / opentelemetry-exporter-otlp*"
ext_has "$IQW_REPO" "FastAPI instrumented" 'FastAPIInstrumentor' '*.py'
ext_has "$IQW_REPO" "outbound httpx instrumented (CCTNS, OCR, KIS)" 'HTTPXClientInstrumentor' '*.py'
ext_has "$IQW_REPO" "X-Correlation-Id handled" '[Xx]-[Cc]orrelation-[Ii]d' '*.py'
ext_has "$IQW_REPO" "GET /ready" '["'"'"']/ready["'"'"']' '*.py'
iqw_pytest
docker_ok || finish P6-04
kit_controls quick
kit_install && pubsub_up || finish P6-04
build_iqw || finish P6-04
manifest_check iqw "$IQW_REPO/platform-conformance.yaml"
kit_eval "kit against IQW: CF-TOKEN, CF-NO-LOCAL-LOGIN, CF-SCOPE, CF-HEALTH, CF-TRACE" "$IQW_REPO/platform-conformance.yaml" green CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-SCOPE,CF-HEALTH,CF-TRACE
finish P6-04
