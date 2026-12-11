#!/usr/bin/env bash
# P5-05 Shell and edge: Search, Case360, entity review and entity detail pages; /api/entity-registry/ and
# /api/read-models/ edge routes (D-P5-5).
# Oracle: platform-web typecheck/tests/build; static page wiring; the real platform-web image with every upstream on the
# echo stub (_edge_probe.mjs full/bare).
source "$(dirname "$0")/_lib.sh"
echo "== P5-05 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
W=apps/platform-web/src
for re in '/api/entity-registry/v1/candidates' '/api/entity-registry/v1/merges' '/api/entity-registry/v1/entities' '/api/read-models/v1/case360' '/api/read-models/v1/search'; do
  src_has "platform-web calls $re" "$re" "$W"
done
for re in '#search' '#entities/review' '#cases/' '#entities/'; do src_has "platform-web shell route $re" "$re" "$W"; done
src_lacks "platform-web never renders fingerprints" 'fingerprints|name_key|fingerprint_key_id' "$W"
src_has "the edge renders ENTITY_REGISTRY_API_HOST" 'ENTITY_REGISTRY_API_HOST' deploy/edge Dockerfile.platform-web
src_has "the edge renders READ_MODELS_API_HOST" 'READ_MODELS_API_HOST' deploy/edge Dockerfile.platform-web
test_has "platform-web tests cover the review queue" 'entities/review|EntityReview|candidates' "$W"
test_has "platform-web tests cover Case360" 'case360|Case360' "$W"
for k in en te; do src_has "locale $k has entity review strings" 'review|Review' "$W/locales/$k.ts"; done
ws_green apps/platform-web
docker_ok || finish P5-05
net_up && stub_up || finish P5-05
img_build adr006-p5-edge:oracle Dockerfile.platform-web || finish P5-05
HOSTS=(-e DOPAMS_UI_HOST=dopams-ui:8080 -e DOPAMS_API_HOST=dopams-api:8080 -e FORENSIC_UI_HOST=forensic-ui:8080 -e FORENSIC_API_HOST=forensic-api:8080
  -e SOCIAL_MEDIA_UI_HOST=social-media-ui:8080 -e SOCIAL_MEDIA_API_HOST=social-media-api:8080 -e KAVACH_UI_HOST=kavach-ui:8080 -e KAVACH_API_HOST=kavach-api:8080)
Ef="adr006-p5-edge-$$"
ctr_run "$Ef" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 "${HOSTS[@]}" \
  -e ENTITY_REGISTRY_API_HOST=entity-registry-api:8080 -e READ_MODELS_API_HOST=read-models-api:8080 adr006-p5-edge:oracle
sleep 1; EP="$(host_port "$Ef")"
if [ -n "$EP" ] && wait_http "http://127.0.0.1:$EP/"; then grn "edge container up (all routes)"; node "$PIPE/checks/_edge_probe.mjs" full "http://127.0.0.1:$EP" || fail=1
else red "edge container did not answer"; docker logs "$Ef" 2>&1 | tail -15 | sed 's/^/       /'; fi
Eb="adr006-p5-edge-bare-$$"
ctr_run "$Eb" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 "${HOSTS[@]}" adr006-p5-edge:oracle
sleep 1; BP="$(host_port "$Eb")"
if [ -n "$BP" ] && wait_http "http://127.0.0.1:$BP/"; then node "$PIPE/checks/_edge_probe.mjs" bare "http://127.0.0.1:$BP" || fail=1
else red "edge without the new host variables did not start"; docker logs "$Eb" 2>&1 | tail -15 | sed 's/^/       /'; fi
finish P5-05
