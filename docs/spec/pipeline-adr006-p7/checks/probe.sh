#!/usr/bin/env bash
# Agent-callable: run one oracle probe exactly as its phase oracle does, without the rest of the oracle.
#   bash probe.sh otel        P7-01 telemetry probe (Jaeger; needs packages/api-core built)
#   bash probe.sh events      P7-02 event trace probe (Postgres + Kafka + Jaeger)
#   bash probe.sh guard       P7-05 internal caller guard probe (needs packages/api-core built)
#   bash probe.sh callers     P7-05 callers.json check
#   bash probe.sh manifests   P7-06 manifests check (renders + snapshot drift + mesh)
#   bash probe.sh workflows   P7-08 workflows check
source "$(dirname "$0")/_lib.sh"
REG=packages/api-core/dist/telemetry/register.js
case "${1:-}" in
  otel) docker_ok && jaeger_up || exit 1
    OTEL_EXPORTER_OTLP_ENDPOINT="$OTLP_HTTP_URL" OTEL_SERVICE_NAME=p7-oracle-probe JAEGER_URL="$JAEGER_URL" node --import "./$REG" "$PIPE/checks/_otel_probe.mjs" export
    env -u OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME=p7-oracle-probe node --import "./$REG" "$PIPE/checks/_otel_probe.mjs" noexport;;
  events) docker_ok && pg_up && kafka_up && jaeger_up || exit 1
    psql_c -d postgres -c "CREATE DATABASE p7probe" >/dev/null
    PG_URL="$PG_BASE/p7probe" OTEL_EXPORTER_OTLP_ENDPOINT="$OTLP_HTTP_URL" OTEL_SERVICE_NAME=p7-oracle-events node --import "./$REG" "$PIPE/checks/_event_trace_probe.mjs";;
  guard|callers) node "$PIPE/checks/_guard_probe.mjs" "$1";;
  manifests) mkdir -p "$TMPD/r"; SNAPSHOTS="${ADR006_P7_SNAPSHOTS:-$HOME/.cache/adr006-p7/snapshots}" node "$PIPE/checks/_manifests_check.mjs" "$TMPD/r";;
  workflows) node "$PIPE/checks/_workflows_check.mjs";;
  *) echo "usage: probe.sh otel|events|guard|callers|manifests|workflows"; exit 2;;
esac
