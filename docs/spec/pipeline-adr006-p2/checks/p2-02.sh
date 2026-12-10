#!/usr/bin/env bash
# P2-02 Edge routes in platform-web. Independent oracle: builds the real platform-web image and probes it against an echo stub.
source "$(dirname "$0")/_lib.sh"
echo "== P2-02 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
grep -q "EDGE_UPSTREAM_SCHEME" Dockerfile.platform-web && grn "Dockerfile.platform-web renders with EDGE_UPSTREAM_SCHEME" || red "Dockerfile.platform-web does not read EDGE_UPSTREAM_SCHEME"
for v in DOPAMS FORENSIC SOCIAL_MEDIA KAVACH; do
  { grep -rq "${v}_UI_HOST" Dockerfile.platform-web deploy/edge nginx.platform*.conf 2>/dev/null && grep -rq "${v}_API_HOST" Dockerfile.platform-web deploy/edge nginx.platform*.conf 2>/dev/null; } && grn "edge reads ${v}_UI_HOST / ${v}_API_HOST" || red "edge does not read ${v}_UI_HOST / ${v}_API_HOST"
done
# local TLS edge parity (static; the running local stack is exercised in P2-06)
L=deploy/nginx/policing-platform.local.conf
for p in /dopams/ /forensic/ /social/ /kavach/ /api/dopams/ /api/forensic/ /api/social-media/ /api/kavach/; do grep -q "location[^{]*$p" "$L" && grn "local edge has $p" || red "local edge lacks $p"; done
grep -qE 'set \$[a-z_]*pilot_claim' "$L" && red "local edge still defines synthetic pilot claims" || grn "local edge defines no synthetic claims"
grep -qiE 'proxy_set_header[[:space:]]+X-Platform-Claims(-Verified)?[[:space:]]+[^" ;]' "$L" && red "local edge injects X-Platform-Claims values" || grn "local edge injects no X-Platform-Claims value"
grep -qiE 'proxy_set_header[[:space:]]+X-Platform-Claims[[:space:]]+""' "$L" && grn "local edge strips X-Platform-Claims" || red "local edge does not strip X-Platform-Claims"
ws_green apps/platform-web
ws_build apps/platform-web
# the real image, against the echo stub
if docker_ok && net_up && stub_up; then
  if img_build adr006-p2-edge:oracle Dockerfile.platform-web; then
    E="adr006-p2-edge-$$"
    ctr_run "$E" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 \
      -e DOPAMS_UI_HOST=dopams-ui:8080 -e DOPAMS_API_HOST=dopams-api:8080 -e FORENSIC_UI_HOST=forensic-ui:8080 -e FORENSIC_API_HOST=forensic-api:8080 \
      -e SOCIAL_MEDIA_UI_HOST=social-media-ui:8080 -e SOCIAL_MEDIA_API_HOST=social-media-api:8080 -e KAVACH_UI_HOST=kavach-ui:8080 -e KAVACH_API_HOST=kavach-api:8080 \
      adr006-p2-edge:oracle
    sleep 1; EP="$(host_port "$E")"
    if [ -n "$EP" ] && wait_http "http://127.0.0.1:$EP/"; then
      grn "edge container up (all domains)"
      node "$PIPE/checks/_edge_probe.mjs" full "http://127.0.0.1:$EP" || fail=1
    else red "edge container did not answer"; docker logs "$E" 2>&1 | tail -15 | sed 's/^/       /'; fi
    B="adr006-p2-edge-bare-$$"
    ctr_run "$B" --network "$DOCKER_NET" -p 127.0.0.1::8080 -e PORT=8080 -e EDGE_UPSTREAM_SCHEME=http -e PLATFORM_API_HOST=platform-api:8080 adr006-p2-edge:oracle
    sleep 1; BP="$(host_port "$B")"
    if [ -n "$BP" ] && wait_http "http://127.0.0.1:$BP/"; then
      node "$PIPE/checks/_edge_probe.mjs" bare "http://127.0.0.1:$BP" || fail=1
    else red "edge without domain variables did not start"; docker logs "$B" 2>&1 | tail -15 | sed 's/^/       /'; fi
  fi
fi
finish P2-02
