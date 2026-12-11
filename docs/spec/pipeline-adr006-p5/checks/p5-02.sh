#!/usr/bin/env bash
# P5-02 Producers of entity.observed.v1: case-fir (FIR accused), DOPAMS subjects, social-media actors (D-P5-2).
# Oracle: static wiring; the case-fir image against the oracle's CCTNS stub (_cctns_stub.mjs, unmasked identifiers only
# under cctns.person.identifiers.read) on throwaway Postgres + Kafka; _entity_probe.mjs fir recomputes every fingerprint;
# cctns.fir.v1 still flows (_events_probe.mjs fir); after a restart nothing is republished; suites. DOPAMS and
# social-media producers are proven end to end on real images in P5-06.
source "$(dirname "$0")/_lib.sh"
echo "== P5-02 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
src_has "simulator defines cctns.person.identifiers.read" 'cctns\.person\.identifiers\.read' apps/cctns-simulator/src
test_has "simulator tests cover the identifiers scope" 'cctns\.person\.identifiers\.read' apps/cctns-simulator/src
src_has "cctns connector takes a scopes option" 'scopes' packages/api-integrations/src/connectors/cctns-connector.ts
for a in case-fir dopams social-media; do
  src_has "$a builds observations with the api-core chassis" 'buildObservationEnvelope' "apps/$a-api/src"
  src_has "$a reads the fingerprint key through fingerprinterFromEnv" 'fingerprinterFromEnv' "apps/$a-api/src"
  test_has "$a tests assert entity.observed.v1" 'entity\.observed\.v1' "apps/$a-api/src"
done
src_has "case-fir requests the identifiers scope" 'cctns\.person\.identifiers\.read' apps/case-fir-api/src
src_has "case-fir fetches FIR detail" 'getFir' apps/case-fir-api/src
src_lacks "kavach does not request the identifiers scope" 'identifiers\.read' apps/kavach-api/src
new_migration 'apps/dopams-api/migrations/*' && grn "new dopams migration" || red "no new dopams migration"
dm="$({ git diff --name-only --diff-filter=A "$BASE" -- 'apps/dopams-api/migrations/*'; git ls-files --others --exclude-standard -- 'apps/dopams-api/migrations/*'; } | sort -u)"
[ -n "$dm" ] && grep -q 'entity_observation_seq' $dm && grn "dopams migration creates entity_observation_seq" || red "no dopams migration creating entity_observation_seq"
need_file apps/dopams-api/scripts/emit-entity-observations.ts; need_file apps/social-media-api/scripts/emit-entity-observations.ts
src_has "social-media serves POST /api/v1/actors" "post\\([\"'\`]/api/v1/actors[\"'\`]" apps/social-media-api/src
src_has "social-media upsertActor has a caller" 'upsertActor\(' apps/social-media-api/src/routes
for a in case-fir social-media; do src_lacks "$a computes no HMAC itself" 'createHmac' "apps/$a-api/src"; done
src_lacks "no producer logs a raw mobile / uid / Aadhaar value" '(log|logger)\.[a-z]+\([^)]*(mobile_no|uid_no|mobile_numbers|aadhaar)' apps/case-fir-api/src apps/dopams-api/src apps/social-media-api/src
no_outbox_copies
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
run "conformance CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB (case-fir, dopams, social-media)" node scripts/check-platform-conformance.mjs --enforce CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB --services case-fir,dopams,social-media

docker_ok || finish P5-02
net_up && pg_up && kafka_up || finish P5-02
KAFKA_BROKERS="$KAFKA_BROKERS" node "$PIPE/checks/_entity_probe.mjs" topics || fail=1
img_build adr006-p5-case-fir:oracle Dockerfile.case-fir-api || finish P5-02
psql_c -d postgres -c "CREATE DATABASE case_fir" >/dev/null || red "createdb case_fir"
node "$PIPE/checks/_cctns_stub.mjs" >"$TMPD/stub.out" 2>"$TMPD/stub.err" & STUB_PID=$!
trap 'kill $STUB_PID 2>/dev/null; cleanup' EXIT
for i in $(seq 1 20); do grep -q '^PERSONS_FILE=' "$TMPD/stub.out" 2>/dev/null && break; sleep 0.5; done
eval "$(grep -E '^(PORT|LAST_SEQ|EXPECT_FIRS|PERSONS_FILE)=' "$TMPD/stub.out" | sed 's/^/export STUB_/')"
CF="adr006-p5-casefir-$$"
ctr_run "$CF" --network "$DOCKER_NET" --add-host host.docker.internal:host-gateway -p 127.0.0.1::8080 \
  -e PORT=8080 -e NODE_ENV=production -e DATABASE_SSL=false \
  -e "CCTNS_DATABASE_URL=postgres://postgres:oracle@$PG_CONTAINER:5432/case_fir" \
  -e EVENT_TRANSPORT=kafka -e "KAFKA_BROKERS=$KAFKA_INTERNAL" \
  -e CONNECTOR_MODE_CCTNS=simulator -e "CCTNS_SIM_BASE_URL=http://host.docker.internal:$STUB_PORT/cctns/v1" \
  -e CCTNS_SIM_CLIENT_ID=oracle-client -e "CCTNS_SIM_CLIENT_SECRET=oracle-$(openssl rand -hex 8)" \
  -e "ENTITY_FINGERPRINT_KEY=$ORACLE_FP_KEY" -e "ENTITY_FINGERPRINT_KEY_ID=$ORACLE_FP_KEY_ID" \
  -e CASE_FIR_POLL_INTERVAL_MS=2000 -e OUTBOX_RELAY_INTERVAL_MS=1000 -e INTERNAL_OIDC_AUDIENCE=https://case-fir.oracle.invalid \
  -e INTERNAL_OIDC_ALLOWED_EMAILS=scheduler@oracle.invalid \
  adr006-p5-case-fir:oracle || finish P5-02
CFP="$(host_port "$CF" 8080)"
if wait_http "http://127.0.0.1:$CFP/health"; then grn "case-fir container answers /health"; else red "case-fir did not start"; docker logs --tail 40 "$CF" 2>&1 | sed 's/^/       /'; finish P5-02; fi
export PG_URL="$PG_BASE/case_fir" EXPECT_FIRS="$STUB_EXPECT_FIRS" LAST_SEQ="$STUB_LAST_SEQ" PERSONS_FILE="$STUB_PERSONS_FILE"
node "$PIPE/checks/_events_probe.mjs" fir || fail=1
FP_KEY="$ORACLE_FP_KEY" FP_KEY_ID="$ORACLE_FP_KEY_ID" node "$PIPE/checks/_entity_probe.mjs" fir || fail=1
grep -q 'token scopes=.*cctns\.person\.identifiers\.read' "$TMPD/stub.err" && grn "case-fir requested cctns.person.identifiers.read" || red "case-fir never requested the identifiers scope"
grep -q 'identifiers=true' "$TMPD/stub.err" && grn "case-fir fetched FIR detail with identifiers" || red "case-fir never fetched FIR detail with identifiers"
lg="$(docker logs "$CF" 2>&1)"
grep -qE '9876543210|98765 43210|234567890123|9123456789|Ravi|Sita Devi|Rahim' <<<"$lg" && red "case-fir logs contain a raw identifier or name" || grn "no raw identifier or name in case-fir logs"
grep -qE 'postgres://[^ ]*:[^ @]+@' <<<"$lg" && red "case-fir logs contain a database URL with credentials" || grn "no database URL in case-fir logs"
docker restart "$CF" >/dev/null && wait_http "http://127.0.0.1:$(host_port "$CF" 8080)/health" && sleep 10
echo "  -- after restart (re-scan window re-reads the feed; nothing may be republished) --"
FP_KEY="$ORACLE_FP_KEY" FP_KEY_ID="$ORACLE_FP_KEY_ID" node "$PIPE/checks/_entity_probe.mjs" fir || fail=1
docker rm -f "$CF" >/dev/null 2>&1
ws_green apps/cctns-simulator packages/api-integrations
api_green case-fir dopams social-media
api_green kavach
finish P5-02
