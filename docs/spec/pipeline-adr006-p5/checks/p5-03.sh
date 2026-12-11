#!/usr/bin/env bash
# P5-03 Entity Registry service apps/entity-registry-api (D-P5-3).
# Oracle: static shape; conformance for entity-registry; the real image on throwaway Postgres + Kafka with an oracle
# test signing key; _entity_probe.mjs registry publishes observations and drives candidates, accept/reject/revert, scope,
# roles, events and audit; the service suite.
source "$(dirname "$0")/_lib.sh"
echo "== P5-03 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
D=apps/entity-registry-api
need_file "$D/package.json"; need_file Dockerfile.entity-registry-api
jq -e '.name=="@puda/entity-registry-api" and (.scripts.migrate|type=="string") and (.scripts.test|type=="string") and (.scripts.typecheck|type=="string")' "$D/package.json" >/dev/null 2>&1 \
  && grn "@puda/entity-registry-api with migrate/test/typecheck scripts" || red "$D/package.json: name @puda/entity-registry-api + migrate/test/typecheck scripts"
jq -e '.workspaces | index("apps/entity-registry-api") or index("apps/*")' package.json >/dev/null 2>&1 && grn "root workspaces include the service" || red "root package.json workspaces lack apps/entity-registry-api"
for re in 'createPlatformTokenAuth' 'isWithinScope' 'createEventConsumer' 'enqueueEvent' 'createOutboxRelay' '/internal/outbox/sweep' '/internal/pubsub/' \
          "[\"'\`]entity\\.resolved\\.v1[\"'\`]" "[\"'\`]entity\\.linked\\.v1[\"'\`]" "[\"'\`]audit\\.event\\.v1[\"'\`]" 'ENTITY_REVIEW_FORBIDDEN' 'CANDIDATE_NOT_OPEN' 'MERGE_ALREADY_REVERTED' 'ap-hierarchy'; do
  src_has "entity-registry: /$re/" "$re" "$D/src"
done
grep -q 'ap-hierarchy.json' Dockerfile.entity-registry-api && grn "image carries the hierarchy file" || red "Dockerfile.entity-registry-api does not copy ap-hierarchy.json"
git grep -lE --untracked 'entity_registry' -- "$D/migrations" >/dev/null 2>&1 && grn "migrations use schema entity_registry" || red "no entity_registry schema in $D/migrations"
hits="$(grep -rniE '^[[:space:]]*(mobile|mobile_no|mobile_numbers|phone|phone_number|aadhaar|uid_no|full_name|display_name|canonical_name|name_en|date_of_birth|age|age_yrs|handle|handles)[[:space:]]+(text|varchar|character|jsonb|int|integer|smallint|date)' "$D/migrations" 2>/dev/null | head -3)"
[ -z "$hits" ] && grn "no raw identifier column in the registry schema (G-P5-008)" || red "registry migrations declare raw identifier columns: $hits"
src_lacks "the registry computes no fingerprint (it only compares them)" 'createHmac|createFingerprinter' "$D/src"
src_lacks "no service-to-service HTTP write from the registry" '(fetch|axios|got)\([^)]*(dopams|forensic|social|case-fir|kavach)' "$D/src"
test_has "registry tests cover accept / reject / revert" 'revert' "$D/src"
test_has "registry tests assert no automatic merge" 'auto|candidate' "$D/src"
no_outbox_copies
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
run "conformance CF-TOKEN, CF-SCOPE, CF-HEALTH, CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB enforced (entity-registry)" node scripts/check-platform-conformance.mjs --enforce CF-TOKEN,CF-SCOPE,CF-HEALTH,CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB --services entity-registry
grep -E -- '--enforce' .github/workflows/ci.yml | grep -q 'entity-registry' && grn "CI enforces conformance for entity-registry" || red "ci.yml has no --enforce step naming entity-registry"
run "conformance test suite" node --test scripts/__tests__/check-platform-conformance.test.mjs

docker_ok || finish P5-03
net_up && pg_up && kafka_up || finish P5-03
KAFKA_BROKERS="$KAFKA_BROKERS" node "$PIPE/checks/_entity_probe.mjs" topics || fail=1
img_build adr006-p5-entity-registry:oracle Dockerfile.entity-registry-api || finish P5-03
psql_c -d postgres -c "CREATE DATABASE entity_registry" >/dev/null || red "createdb entity_registry"
export KEY_FILE="$TMPD/oracle-key.json"
PUB="$(KEY_FILE="$KEY_FILE" node "$PIPE/checks/_entity_probe.mjs" keygen | sed -n 's/^PUBLIC_KEYS=//p')"
[ -n "$PUB" ] && grn "oracle test signing key generated" || red "keygen failed"
ER="adr006-p5-registry-$$"
ctr_run "$ER" --network "$DOCKER_NET" -p 127.0.0.1::8080 \
  -e PORT=8080 -e NODE_ENV=production -e DATABASE_SSL=false \
  -e "ENTITY_DATABASE_URL=postgres://postgres:oracle@$PG_CONTAINER:5432/entity_registry" \
  -e EVENT_TRANSPORT=kafka -e "KAFKA_BROKERS=$KAFKA_INTERNAL" -e OUTBOX_RELAY_INTERVAL_MS=1000 \
  -e "PLATFORM_TOKEN_PUBLIC_KEYS=$PUB" -e PLATFORM_LOGIN_URL=https://platform.oracle.invalid -e ALLOWED_ORIGINS=https://platform.oracle.invalid \
  -e INTERNAL_OIDC_AUDIENCE=https://entity-registry.oracle.invalid -e INTERNAL_OIDC_ALLOWED_EMAILS=scheduler@oracle.invalid \
  adr006-p5-entity-registry:oracle || finish P5-03
EP="$(host_port "$ER" 8080)"
if wait_http "http://127.0.0.1:$EP/health"; then grn "entity-registry container answers /health"; else red "entity-registry did not start"; docker logs --tail 40 "$ER" 2>&1 | sed 's/^/       /'; finish P5-03; fi
sleep 3
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$EP/ready")" = 200 ] && grn "entity-registry /ready 200" || red "entity-registry /ready not 200"
for p in /internal/outbox/sweep /internal/pubsub/entity.observed.v1; do
  c="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$EP$p")"; [ "$c" = 401 ] && grn "POST $p without OIDC bearer -> 401" || red "POST $p without bearer -> $c (want 401)"
done
API_URL="http://127.0.0.1:$EP" PG_URL="$PG_BASE/entity_registry" FP_KEY="$ORACLE_FP_KEY" FP_KEY_ID="$ORACLE_FP_KEY_ID" node "$PIPE/checks/_entity_probe.mjs" registry || fail=1
lg="$(docker logs "$ER" 2>&1)"
grep -qE 'postgres://[^ ]*:[^ @]+@' <<<"$lg" && red "entity-registry logs contain a database URL with credentials" || grn "no database URL in entity-registry logs"
grep -qE '[0-9a-f]{64}' <<<"$lg" && red "entity-registry logs contain a 64-hex value (fingerprint)" || grn "no fingerprint in entity-registry logs"
docker rm -f "$ER" >/dev/null 2>&1
api_green entity-registry
finish P5-03
