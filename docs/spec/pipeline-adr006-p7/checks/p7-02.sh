#!/usr/bin/env bash
# P7-02 Trace context through events (D-P7-2; contract section 2): outbox trace_context column in every producer, relay
# PRODUCER span + traceparent header, Kafka and Pub/Sub push CONSUMER spans, DLQ keeps the headers. Oracle: migrations
# (add-only, one per producer, registered, idempotent SQL shape); suites; _event_trace_probe.mjs with the real api-core
# code against Postgres + Kafka + Jaeger. The real migration runners apply them on the one-URL stack in P7-04.
source "$(dirname "$0")/_lib.sh"
echo "== P7-02 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
for a in "${NODE_APIS[@]}"; do d="$(mig_dir "$a")"
  f="$( { git diff --name-only --diff-filter=A "$BASE" -- "$d"; git ls-files --others --exclude-standard -- "$d"; } | grep -E 'outbox_trace_context[^/]*\.sql$' | head -1)"
  if [ -z "$f" ]; then red "$a: no new migration *outbox_trace_context*.sql in $d"; continue; fi
  body="$(grep -vE '^[[:space:]]*--' "$f" | tr -s ' \n\t' ' ')"
  grep -qiE 'ALTER TABLE [^;]*event_outbox[^;]* ADD COLUMN IF NOT EXISTS trace_context jsonb' <<<"$body" && grn "$a: $f adds trace_context jsonb IF NOT EXISTS" || red "$a: $f does not ALTER TABLE … event_outbox ADD COLUMN IF NOT EXISTS trace_context jsonb"
  grep -qiE 'NOT NULL|DEFAULT|UPDATE |DELETE |DROP ' <<<"$body" && red "$a: $f has NOT NULL / DEFAULT / UPDATE / DELETE / DROP (must be additive nullable only)" || grn "$a: migration is additive and nullable"
  [[ "$(basename "$f")" =~ ^[0-9]{3}_[a-z0-9_]*outbox_trace_context[a-z0-9_]*\.sql$ ]] && grn "$a: file name follows NNN_*.sql (the manifests scan the directory)" || red "$a: $(basename "$f") does not match ^NNN_….sql"
done
src_has "HandleMessageMeta has headers" 'headers\?:[[:space:]]*Record<string,[[:space:]]*string>' packages/api-core/src/events/consumer.ts
src_has "runKafkaConsumer passes the message headers" 'message\.headers' packages/api-core/src/events/consumer.ts
src_has "registerPubSubPush passes the message attributes" 'attributes' packages/api-core/src/events/pubsub-push.ts
src_has "relay records a PRODUCER span" 'SpanKind\.PRODUCER' 'packages/api-core/src/events/**'
src_has "consumer records a CONSUMER span" 'SpanKind\.CONSUMER' 'packages/api-core/src/events/**'
src_has "kavach events carry trace context" 'traceparent|trace_context|SpanKind\.(PRODUCER|CONSUMER)' 'apps/kavach-api/src/events/**' 'packages/api-core/src/events/**'
test_has "api-core tests cover header round trip" 'traceparent' 'packages/api-core/src/**'
# no_outbox_copies (carried from P4/P5): no app re-implements the outbox relay / claim SQL.
hits="$(git grep -nE '(SKIP LOCKED)[^;]*event_outbox' -- 'apps/*/src/**' "${NOTEST[@]}" 2>/dev/null | grep -v 'apps/kavach-api/src/events/' | head -3)"
[ -z "$hits" ] && grn "no outbox claim SQL copied into an app" || red "outbox claim SQL copied: $hits"
pkg_build
ws_green packages/api-core
docker_ok || finish P7-02
disk_guard 10 || finish P7-02
REG=packages/api-core/dist/telemetry/register.js
[ -f "$REG" ] || { red "$REG not built"; finish P7-02; }
pg_up "$SUITE_PG_IMAGE" && kafka_up && jaeger_up || finish P7-02
api_green kavach entity-registry read-side dopams
psql_c -d postgres -c "CREATE DATABASE p7probe" >/dev/null || red "createdb p7probe"
if PG_URL="$PG_BASE/p7probe" OTEL_EXPORTER_OTLP_ENDPOINT="$OTLP_HTTP_URL" OTEL_SERVICE_NAME=p7-oracle-events \
    node --import "./$REG" "$PIPE/checks/_event_trace_probe.mjs" >"$TMPD/ev.out" 2>&1; then grn "event trace probe: $(grep -c '^  ok' "$TMPD/ev.out") ok"
else red "event trace probe"; grep -E 'RED|Error' "$TMPD/ev.out" | head -14 | sed 's/^/       /'; fi
finish P7-02
