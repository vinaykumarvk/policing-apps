#!/usr/bin/env bash
# P5-04 Read side apps/read-side-api: Case360 v2 and Search from events; platform fixture Case360 removed (D-P5-4).
# Oracle: static shape; conformance for read-models and search; the real image on throwaway Postgres + Kafka;
# _entity_probe.mjs readside publishes FIR, finding, observation, resolved and linked events and checks Case360, Search,
# scope filtering, version handling and audit; platform-api and read-side suites.
source "$(dirname "$0")/_lib.sh"
echo "== P5-04 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
D=apps/read-side-api
need_file "$D/package.json"; need_file Dockerfile.read-side-api
jq -e '.name=="@puda/read-side-api" and (.scripts.migrate|type=="string") and (.scripts.test|type=="string") and (.scripts.typecheck|type=="string")' "$D/package.json" >/dev/null 2>&1 \
  && grn "@puda/read-side-api with migrate/test/typecheck scripts" || red "$D/package.json: name @puda/read-side-api + migrate/test/typecheck scripts"
for re in 'createPlatformTokenAuth' 'isWithinScope|unitPathPredicate|scopePredicate' 'createEventConsumer' 'enqueueEvent' 'createOutboxRelay' '/internal/outbox/sweep' '/internal/pubsub/' \
          "[\"'\`]cctns\\.fir\\.v1[\"'\`]" "[\"'\`]forensic\\.finding\\.v1[\"'\`]" "[\"'\`]entity\\.observed\\.v1[\"'\`]" "[\"'\`]entity\\.resolved\\.v1[\"'\`]" "[\"'\`]entity\\.linked\\.v1[\"'\`]" \
          "[\"'\`]audit\\.event\\.v1[\"'\`]" 'platform\.case360\.v2' 'CASE_NOT_FOUND' 'ap-hierarchy'; do
  src_has "read-side: /$re/" "$re" "$D/src"
done
grep -q 'ap-hierarchy.json' Dockerfile.read-side-api && grn "image carries the hierarchy file" || red "Dockerfile.read-side-api does not copy ap-hierarchy.json"
git grep -lE --untracked 'read_side' -- "$D/migrations" >/dev/null 2>&1 && grn "migrations use schema read_side" || red "no read_side schema in $D/migrations"
src_lacks "the read side stores no fingerprint column" '(fingerprints|name_key|phone|national_id)[[:space:]]+(text|jsonb|varchar|character)' "$D/migrations"
src_lacks "no service-to-service HTTP write from the read side" '(fetch|axios|got)\([^)]*(dopams|forensic|social|case-fir|kavach|entity-registry)' "$D/src"
[ ! -e fixtures/platform/cases.json ] && grn "fixtures/platform/cases.json removed" || red "fixtures/platform/cases.json still present"
[ ! -e apps/platform-api/src/services/case-projection.ts ] && grn "platform-api case-projection.ts removed" || red "apps/platform-api/src/services/case-projection.ts still present"
src_lacks "platform-api no longer serves the fixture Case360" 'case-projection|case360\.routes|/cases/:id/case360|platform\.case360\.v1' apps/platform-api/src
test_has "read-side tests cover Case360 and Search" 'case360' "$D/src"
test_has "read-side tests cover scope filtering" 'scope' "$D/src"
no_outbox_copies
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
run "conformance CF-TOKEN, CF-SCOPE, CF-HEALTH, CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB enforced (read-models, search)" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-SCOPE,CF-HEALTH,CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB --services read-models,search
grep -E -- '--enforce' .github/workflows/ci.yml | grep -q 'read-models' && grn "CI enforces conformance for read-models" || red "ci.yml has no --enforce step naming read-models"
run "conformance test suite" node --test scripts/__tests__/check-platform-conformance.test.mjs
run "catalogue check" node scripts/check-platform-catalogue.mjs

docker_ok || finish P5-04
net_up && pg_up && kafka_up || finish P5-04
KAFKA_BROKERS="$KAFKA_BROKERS" node "$PIPE/checks/_entity_probe.mjs" topics || fail=1
img_build adr006-p5-read-side:oracle Dockerfile.read-side-api || finish P5-04
psql_c -d postgres -c "CREATE DATABASE read_side" >/dev/null || red "createdb read_side"
export KEY_FILE="$TMPD/oracle-key.json"
PUB="$(KEY_FILE="$KEY_FILE" node "$PIPE/checks/_entity_probe.mjs" keygen | sed -n 's/^PUBLIC_KEYS=//p')"
RS="adr006-p5-readside-$$"
ctr_run "$RS" --network "$DOCKER_NET" -p 127.0.0.1::8080 \
  -e PORT=8080 -e NODE_ENV=production -e DATABASE_SSL=false \
  -e "READSIDE_DATABASE_URL=postgres://postgres:oracle@$PG_CONTAINER:5432/read_side" \
  -e EVENT_TRANSPORT=kafka -e "KAFKA_BROKERS=$KAFKA_INTERNAL" -e OUTBOX_RELAY_INTERVAL_MS=1000 \
  -e "PLATFORM_TOKEN_PUBLIC_KEYS=$PUB" -e PLATFORM_LOGIN_URL=https://platform.oracle.invalid -e ALLOWED_ORIGINS=https://platform.oracle.invalid \
  -e INTERNAL_OIDC_AUDIENCE=https://read-side.oracle.invalid -e INTERNAL_OIDC_ALLOWED_EMAILS=scheduler@oracle.invalid \
  adr006-p5-read-side:oracle || finish P5-04
RP="$(host_port "$RS" 8080)"
if wait_http "http://127.0.0.1:$RP/health"; then grn "read-side container answers /health"; else red "read-side did not start"; docker logs --tail 40 "$RS" 2>&1 | sed 's/^/       /'; finish P5-04; fi
sleep 3
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$RP/ready")" = 200 ] && grn "read-side /ready 200" || red "read-side /ready not 200"
c="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$RP/internal/outbox/sweep")"; [ "$c" = 401 ] && grn "POST /internal/outbox/sweep without OIDC bearer -> 401" || red "sweep without bearer -> $c (want 401)"
API_URL="http://127.0.0.1:$RP" PG_URL="$PG_BASE/read_side" node "$PIPE/checks/_entity_probe.mjs" readside || fail=1
docker logs "$RS" 2>&1 | grep -qE 'postgres://[^ ]*:[^ @]+@' && red "read-side logs contain a database URL with credentials" || grn "no database URL in read-side logs"
docker rm -f "$RS" >/dev/null 2>&1
api_green read-side
ws_green apps/platform-api
finish P5-04
