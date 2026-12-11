#!/usr/bin/env bash
# P4-02 Case / FIR service owns CCTNS ingestion; kavach consumes the platform envelope (D-P4-2).
# Oracle: static ownership; case-fir image boots with the D-P4-2 env against throwaway Postgres + Kafka and polls the
# oracle's CCTNS stub (_cctns_stub.mjs); envelopes verified on Kafka by _events_probe.mjs fir, also after a restart;
# case-fir, api-integrations and kavach suites.
source "$(dirname "$0")/_lib.sh"
echo "== P4-02 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
need_file apps/case-fir-api/package.json; need_file Dockerfile.case-fir-api
jq -e '.name=="@puda/case-fir-api" and (.scripts.migrate|type=="string") and (.scripts.test|type=="string") and (.scripts.typecheck|type=="string")' apps/case-fir-api/package.json >/dev/null 2>&1 \
  && grn "@puda/case-fir-api with migrate/test/typecheck scripts" || red "apps/case-fir-api/package.json: name @puda/case-fir-api + migrate/test/typecheck scripts"
src_has "case-fir enqueues cctns.fir.v1 through the api-core outbox" 'enqueueEvent' apps/case-fir-api/src
src_has "case-fir names the cctns.fir.v1 topic" "[\"'\`]cctns\\.fir\\.v1[\"'\`]" apps/case-fir-api/src
src_has "case-fir runs the api-core relay" 'createOutboxRelay' apps/case-fir-api/src
src_has "case-fir mounts /internal/cctns/poll" '/internal/cctns/poll' apps/case-fir-api/src
src_has "case-fir mounts /internal/outbox/sweep" '/internal/outbox/sweep' apps/case-fir-api/src
src_lacks "kavach-api no longer polls CCTNS" 'createCursorPoller|CCTNS_POLLER_LOCK_KEY|cctns-poller|CursorPoller' apps/kavach-api/src
src_lacks "kavach-api writes no connector_cursor" '(INSERT INTO|UPDATE)[[:space:]]+(kavach\.)?connector_cursor' apps/kavach-api/src
src_has "kavach FIR consumer built on createEventConsumer" 'createEventConsumer' apps/kavach-api/src
src_lacks "legacy whole-event FIR format no longer produced or parsed in apps" '(buildFirEvent|validateFirEvent)([^A-Za-z0-9_]|$)' apps
new_migration 'apps/kavach-api/migrations/*' && grn "new kavach migration added" || red "no new kavach migration (event_consumed + key copy)"
km="$({ git diff --name-only --diff-filter=A "$BASE" -- 'apps/kavach-api/migrations/*'; git ls-files --others --exclude-standard -- 'apps/kavach-api/migrations/*'; } | sort -u)"
[ -n "$km" ] && grep -qE 'event_consumed' $km && grep -qE 'consumed_event' $km && grn "kavach migration creates event_consumed and copies consumed_event keys" || red "kavach migration lacks event_consumed / consumed_event copy"
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
run "conformance CF-HEALTH, CF-NO-LOCAL-LOGIN, CF-NO-CROSS-DB enforced (case-fir, kavach)" node scripts/check-platform-conformance.mjs --enforce CF-HEALTH,CF-NO-LOCAL-LOGIN,CF-NO-CROSS-DB --services case-fir,kavach
no_outbox_copies

docker_ok || finish P4-02
net_up && pg_up && kafka_up || finish P4-02
img_build adr006-p4-case-fir:oracle Dockerfile.case-fir-api || finish P4-02
psql_c -d postgres -c "CREATE DATABASE case_fir" >/dev/null || red "createdb case_fir"
node "$PIPE/checks/_cctns_stub.mjs" >"$TMPD/stub.out" 2>"$TMPD/stub.err" & STUB_PID=$!
trap 'kill $STUB_PID 2>/dev/null; cleanup' EXIT
for i in $(seq 1 20); do grep -q '^EXPECT_FIRS=' "$TMPD/stub.out" 2>/dev/null && break; sleep 0.5; done
eval "$(grep -E '^(PORT|LAST_SEQ|EXPECT_FIRS)=' "$TMPD/stub.out" | sed 's/^/export STUB_/')"
CF="adr006-p4-casefir-$$"
ctr_run "$CF" --network "$DOCKER_NET" --add-host host.docker.internal:host-gateway -p 127.0.0.1::8080 \
  -e PORT=8080 -e NODE_ENV=production -e DATABASE_SSL=false \
  -e "CCTNS_DATABASE_URL=postgres://postgres:oracle@$PG_CONTAINER:5432/case_fir" \
  -e EVENT_TRANSPORT=kafka -e "KAFKA_BROKERS=$KAFKA_INTERNAL" \
  -e CONNECTOR_MODE_CCTNS=simulator -e "CCTNS_SIM_BASE_URL=http://host.docker.internal:$STUB_PORT/cctns/v1" \
  -e CCTNS_SIM_CLIENT_ID=oracle-client -e "CCTNS_SIM_CLIENT_SECRET=oracle-$(openssl rand -hex 8)" \
  -e CASE_FIR_POLL_INTERVAL_MS=2000 -e OUTBOX_RELAY_INTERVAL_MS=1000 -e INTERNAL_OIDC_AUDIENCE=https://case-fir.oracle.invalid \
  adr006-p4-case-fir:oracle || finish P4-02
CFP="$(host_port "$CF" 8080)"
if wait_http "http://127.0.0.1:$CFP/health"; then grn "case-fir container answers /health"; else red "case-fir did not start"; docker logs --tail 40 "$CF" 2>&1 | sed 's/^/       /'; finish P4-02; fi
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$CFP/ready")" = 200 ] && grn "case-fir /ready 200" || red "case-fir /ready not 200"
for p in /internal/cctns/poll /internal/outbox/sweep; do
  c="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$CFP$p")"; [ "$c" = 401 ] && grn "POST $p without OIDC bearer -> 401" || red "POST $p without bearer -> $c (want 401)"
  c="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer not-a-google-token' "http://127.0.0.1:$CFP$p")"; [ "$c" = 401 ] && grn "POST $p with a bad bearer -> 401" || red "POST $p bad bearer -> $c (want 401)"
done
export PG_URL="$PG_BASE/case_fir" EXPECT_FIRS="$STUB_EXPECT_FIRS" LAST_SEQ="$STUB_LAST_SEQ"
node "$PIPE/checks/_events_probe.mjs" fir || fail=1
grep -q 'changes after=' "$TMPD/stub.err" && grn "case-fir polled the CCTNS change feed" || red "the CCTNS stub was never polled"
docker logs "$CF" 2>&1 | grep -qE 'postgres://[^ ]*:[^ @]+@' && red "case-fir logs contain a database URL with credentials" || grn "no database URL in case-fir logs"
docker restart "$CF" >/dev/null && wait_http "http://127.0.0.1:$(host_port "$CF" 8080)/health" && sleep 8
echo "  -- after restart --"; node "$PIPE/checks/_events_probe.mjs" fir || fail=1
docker rm -f "$CF" >/dev/null 2>&1
( export DATABASE_SSL=false; api_green case-fir ) || fail=1
ws_green packages/api-integrations
api_green kavach
finish P4-02
