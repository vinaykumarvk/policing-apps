#!/usr/bin/env bash
# P2-04 Domain UIs mounted under the edge. Independent oracle: builds the four UI images and probes them.
source "$(dirname "$0")/_lib.sh"
echo "== P2-04 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
pkg_build
assert apibase
grep -qE "VITE_PLATFORM_(WEB|API)_URL" cloudbuild-frontend.yaml Dockerfile.dopams-ui Dockerfile.forensic-ui Dockerfile.social-media-ui && red "VITE_PLATFORM_* build args still present" || grn "VITE_PLATFORM_* build args removed"
grep -q "API_UPSTREAM" Dockerfile.dopams-ui Dockerfile.forensic-ui Dockerfile.social-media-ui && red "UI images still reference API_UPSTREAM" || grn "UI images have no API_UPSTREAM"
ws_green apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui
ws_build apps/dopams-ui apps/forensic-ui apps/social-media-ui apps/kavach-ui
assert bundle dopams-ui dopams /dopams/
assert bundle forensic-ui forensic /forensic/
assert bundle social-media-ui social-media /social/
assert bundle kavach-ui kavach /kavach/
if docker_ok; then
  EDGE_ORIGIN="https://edge.oracle.test"
  for spec in "dopams-ui:/dopams/" "forensic-ui:/forensic/" "social-media-ui:/social/"; do
    u="${spec%%:*}"; m="${spec#*:}"
    img_build "adr006-p2-$u:oracle" "Dockerfile.$u" || continue
    c="adr006-p2-$u-edge-$$"; ctr_run "$c" -p 127.0.0.1::8080 -e PORT=8080 -e PLATFORM_EDGE_ORIGIN="$EDGE_ORIGIN" "adr006-p2-$u:oracle"
    sleep 1; p="$(host_port "$c")"
    if [ -n "$p" ] && wait_http "http://127.0.0.1:$p$m"; then node "$PIPE/checks/_ui_probe.mjs" "http://127.0.0.1:$p" "$m" edge "$EDGE_ORIGIN" || fail=1
    else red "$u image did not start without API_UPSTREAM"; docker logs "$c" 2>&1 | tail -10 | sed 's/^/       /'; fi
    c="adr006-p2-$u-plain-$$"; ctr_run "$c" -p 127.0.0.1::8080 -e PORT=8080 "adr006-p2-$u:oracle"
    sleep 1; p="$(host_port "$c")"
    if [ -n "$p" ] && wait_http "http://127.0.0.1:$p$m"; then node "$PIPE/checks/_ui_probe.mjs" "http://127.0.0.1:$p" "$m" plain || fail=1
    else red "$u image did not start without PLATFORM_EDGE_ORIGIN"; fi
  done
  if img_build adr006-p2-kavach-ui:oracle Dockerfile.kavach-ui; then
    c="adr006-p2-kavach-ui-$$"; ctr_run "$c" -p 127.0.0.1::8080 -e PORT=8080 adr006-p2-kavach-ui:oracle
    sleep 1; p="$(host_port "$c")"
    if [ -n "$p" ] && wait_http "http://127.0.0.1:$p/kavach/"; then node "$PIPE/checks/_ui_probe.mjs" "http://127.0.0.1:$p" /kavach/ plain || fail=1
    else red "kavach-ui image did not start"; docker logs "$c" 2>&1 | tail -10 | sed 's/^/       /'; fi
  fi
fi
finish P2-04
