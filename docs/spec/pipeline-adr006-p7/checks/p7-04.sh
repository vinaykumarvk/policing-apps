#!/usr/bin/env bash
# P7-04 Collector and local observability (D-P7-4; contract section 4): two collector configs that validate, the
# one-URL stack with otel-collector + Jaeger, every Node API exporting, the edge exporting over gRPC; the up script prints
# JAEGER_URL and OTLP_HTTP_URL. Oracle: config validation; compose wiring; the stack up; one edge request traced through
# to dopams-api in Jaeger; every in-repo producer's event_outbox has trace_context after the real migration runners
# (closes P7-02's migrations on real databases); stack down.
source "$(dirname "$0")/_lib.sh"
echo "== P7-04 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
Y=deploy/docker-compose/one-url.yml
need_file deploy/otel-collector/config.local.yaml 200; need_file deploy/otel-collector/config.cloud.yaml 200
grep -q 'googlecloud' deploy/otel-collector/config.cloud.yaml && grn "cloud config exports to googlecloud" || red "config.cloud.yaml has no googlecloud exporter"
grep -q 'JAEGER_OTLP_ENDPOINT' deploy/otel-collector/config.local.yaml && grn "local config exports to \${env:JAEGER_OTLP_ENDPOINT}" || red "config.local.yaml does not use JAEGER_OTLP_ENDPOINT"
python3 - "$Y" "${NODE_APIS[@]}" <<'EOF' >"$TMPD/compose.out" 2>&1 && grn "one-url.yml wiring: $(tail -1 "$TMPD/compose.out")" || { red "one-url.yml wiring"; sed 's/^/       /' "$TMPD/compose.out"; }
import sys, yaml
y = yaml.safe_load(open(sys.argv[1])); s = y.get("services", {}); bad = []
def env(svc):
    e = s.get(svc, {}).get("environment", {})
    if isinstance(e, list): e = dict(x.split("=", 1) for x in e if "=" in x)
    # merged anchors are already resolved by yaml.safe_load
    return e or {}
for n, img in (("otel-collector", "otel/opentelemetry-collector-contrib:0.116.0"), ("jaeger", "jaegertracing/all-in-one:1.62.0")):
    if s.get(n, {}).get("image") != img: bad.append(f"service {n} image must be {img}")
for a in sys.argv[2:]:
    if a not in s: continue  # not every API runs in the stack
    e = env(a)
    if e.get("OTEL_EXPORTER_OTLP_ENDPOINT") != "http://otel-collector:4318": bad.append(f"{a}: OTEL_EXPORTER_OTLP_ENDPOINT != http://otel-collector:4318")
    if e.get("OTEL_SERVICE_NAME") != a: bad.append(f"{a}: OTEL_SERVICE_NAME != {a}")
if env("platform-web").get("EDGE_OTLP_GRPC_ENDPOINT") != "otel-collector:4317": bad.append("platform-web: EDGE_OTLP_GRPC_ENDPOINT != otel-collector:4317")
print("\n".join(bad) if bad else f"collector + jaeger present; {sum(1 for a in sys.argv[2:] if a in s)} APIs export; edge exports")
sys.exit(1 if bad else 0)
EOF
grep -q 'JAEGER_URL=' "$UP" && grep -q 'OTLP_HTTP_URL=' "$UP" && grn "up script prints JAEGER_URL and OTLP_HTTP_URL" || red "$UP does not print JAEGER_URL= and OTLP_HTTP_URL="
docker_ok || finish P7-04
for c in local cloud; do
  if otelcol_validate "config.$c.yaml" -e JAEGER_OTLP_ENDPOINT=jaeger:4317 -e GOOGLE_CLOUD_PROJECT=adr006-p7-oracle >"$TMPD/v.$c" 2>&1; then grn "collector config.$c.yaml validates ($COLLECTOR_IMAGE)"
  else red "collector config.$c.yaml does not validate"; tail -8 "$TMPD/v.$c" | sed 's/^/       /'; fi
done
disk_guard 30 || finish P7-04
trap 'stack_down >/dev/null; cleanup' EXIT
if stack_up; then
  for s in otel-collector jaeger platform-web dopams-api entity-registry-api; do
    st="$($COMPOSE ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null | awk -v s="$s" '$1==s{print $2" "$3}')"
    [[ "$st" == running* && "$st" != *unhealthy* ]] && grn "stack service $s running ($st)" || red "stack service $s not running/healthy ($st)"
  done
  NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_stack_trace_probe.mjs" || fail=1
  # every in-repo producer's outbox carries trace_context after the real migration runners (IQW / Knowledge excluded)
  PSQL="$COMPOSE exec -T postgres psql -U postgres -h 127.0.0.1 -qtA"
  for db in platform dopams forensic social_media kavach case_fir entity_registry read_side; do
    n="$($PSQL -d "$db" -c "SELECT count(*) FROM information_schema.tables WHERE table_name='event_outbox'" 2>/dev/null | tr -d '[:space:]')"
    m="$($PSQL -d "$db" -c "SELECT count(*) FROM information_schema.columns WHERE table_name='event_outbox' AND column_name='trace_context' AND data_type='jsonb'" 2>/dev/null | tr -d '[:space:]')"
    [ -n "$n" ] && [ "$n" -ge 1 ] && [ "$n" = "$m" ] && grn "$db: every event_outbox ($n) has trace_context jsonb after migrations" || red "$db: event_outbox tables ${n:-?}, with trace_context ${m:-?}"
  done
  for c in $($COMPOSE ps --format '{{.Name}}' 2>/dev/null); do
    docker logs "$c" 2>&1 | grep -qE 'postgres://[^ :/]+:[^ @]{3,}@' && red "$c logs contain a database URL with credentials" || true
  done; grn "stack logs checked for database URLs"
fi
stack_down
finish P7-04
