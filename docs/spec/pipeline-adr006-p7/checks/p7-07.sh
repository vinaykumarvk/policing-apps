#!/usr/bin/env bash
# P7-07 On-prem proof on kind (D-P7-7; contract section 7): Knative + Istio (STRICT mTLS) + Kafka + Postgres +
# collector + Jaeger, the onprem overlays of platform-api, platform-web, dopams-api and entity-registry-api. Oracle:
# disk; deploy/kind/up.sh; Ready Knative services; PeerAuthentication STRICT; a pod outside the mesh cannot reach an
# API pod directly while an injected pod can; a foreign-namespace pod is blocked by NetworkPolicy; platform sign-in
# through the kind edge; deploy/kind/down.sh removes the cluster.
source "$(dirname "$0")/_lib.sh"
echo "== P7-07 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
need_file deploy/kind/up.sh 300; need_file deploy/kind/down.sh 50
grep -qE 'kind (create|get) cluster|kind create' deploy/kind/up.sh && grep -q 'adr006-p7' deploy/kind/up.sh && grn "up.sh creates kind cluster adr006-p7" || red "up.sh does not create kind cluster adr006-p7"
for v in istio knative kafka postgres jaeger; do grep -qi "$v" deploy/kind/up.sh && grn "up.sh installs $v" || red "up.sh does not mention $v"; done
grep -qE '(istio|knative|net-istio)[^ ]*[0-9]+\.[0-9]+\.[0-9]+' deploy/kind/up.sh && grn "component versions pinned in up.sh" || red "up.sh pins no component versions (x.y.z)"
docker_ok || finish P7-07
disk_guard 30 || finish P7-07
K="kubectl --context kind-adr006-p7"
export ONE_URL_USER="oneurl.officer" ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
kdown(){ bash deploy/kind/down.sh >"$TMPD/kdown.log" 2>&1 || true; }
trap 'kdown; cleanup' EXIT
kdown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 3600} bash deploy/kind/up.sh >"$TMPD/kup.log" 2>"$TMPD/kup.err" </dev/null; then
  KIND_EDGE_URL="$(tail -1 "$TMPD/kup.log" | sed -n 's/^KIND_EDGE_URL=//p')"
  [ -n "$KIND_EDGE_URL" ] && grn "kind stack up, KIND_EDGE_URL=$KIND_EDGE_URL" || red "up.sh did not print KIND_EDGE_URL=<origin> last"
  grep -qE '^KIND_JAEGER_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/kup.log" && grep -qE '^KIND_OTLP_HTTP_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/kup.log" \
    && grn "up.sh printed KIND_JAEGER_URL and KIND_OTLP_HTTP_URL" || red "up.sh did not print KIND_JAEGER_URL / KIND_OTLP_HTTP_URL"
  bash deploy/kind/up.sh >"$TMPD/kup2.log" 2>&1 </dev/null && grn "up.sh is safe to run twice" || red "a second up.sh run failed"
  for s in platform-api platform-web dopams-api entity-registry-api; do
    st="$($K -n policing get ksvc "$s" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)"
    [ "$st" = "True" ] && grn "ksvc $s Ready" || red "ksvc $s not Ready (${st:-absent})"
  done
  [ "$($K get ns policing -o jsonpath='{.metadata.labels.istio-injection}' 2>/dev/null)" = "enabled" ] && grn "namespace policing has sidecar injection" || red "namespace policing lacks istio-injection=enabled"
  [ "$($K -n policing get peerauthentication -o jsonpath='{.items[*].spec.mtls.mode}' 2>/dev/null)" = "STRICT" ] && grn "PeerAuthentication STRICT in policing" || red "no STRICT PeerAuthentication in policing"
  IP="$($K -n policing get pods -l serving.knative.dev/service=dopams-api -o jsonpath='{.items[0].status.podIP}' 2>/dev/null)"
  PORT="$($K -n policing get pods -l serving.knative.dev/service=dopams-api -o jsonpath='{.items[0].spec.containers[?(@.name=="user-container")].ports[0].containerPort}' 2>/dev/null)"
  PORT="${PORT:-8080}"
  if [ -n "$IP" ]; then
    INJ='{"metadata":{"annotations":{"sidecar.istio.io/inject":"true","proxy.istio.io/config":"{\"holdApplicationUntilProxyStarts\":true}"}}}'
    NOINJ='{"metadata":{"annotations":{"sidecar.istio.io/inject":"false"}}}'
    curl_from(){ local ns="$1" ov="$2"; $K -n "$ns" run "p7-probe-$RANDOM" --rm -i --restart=Never --image=curlimages/curl:8.11.1 --quiet --overrides="$ov" \
      -- sh -c "curl -s -o /dev/null -m 8 -w '%{http_code}' http://$IP:$PORT/health; curl -s -m 2 -X POST http://127.0.0.1:15020/quitquitquit >/dev/null 2>&1; true" 2>/dev/null | head -c 3; }
    # 1. STRICT mTLS: same namespace (admitted by the NetworkPolicy), sidecar disabled -> plain text refused
    out="$(curl_from policing "$NOINJ")"
    [ "$out" != "200" ] && grn "a non-mesh pod in namespace policing cannot reach the dopams-api pod (plain text refused: '${out:-none}')" || red "plain-text pod reached dopams-api /health: mTLS not STRICT"
    # 2. the same request from an injected pod in the mesh succeeds (mTLS)
    out="$(curl_from policing "$INJ")"
    [ "$out" = "200" ] && grn "an injected pod in the mesh reaches the dopams-api pod over mTLS" || red "injected pod could not reach dopams-api (got '${out:-none}')"
    # 3. NetworkPolicy: a meshed pod in a foreign namespace (not admitted) gets no connection
    $K create ns p7-foreign >/dev/null 2>&1; $K label ns p7-foreign istio-injection=enabled --overwrite >/dev/null 2>&1
    out="$(curl_from p7-foreign "$INJ")"
    { [ "$out" = "000" ] || [ -z "$out" ]; } && grn "a meshed pod in a foreign namespace is blocked by the default-deny NetworkPolicy" || red "foreign-namespace pod got HTTP '$out' from dopams-api (NetworkPolicy not enforced)"
  else red "no dopams-api pod IP (pod not running)"; fi
  if [ -n "$KIND_EDGE_URL" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
      --data "{\"username\":\"$ONE_URL_USER\",\"password\":\"$ONE_URL_PASSWORD\",\"totp\":\"$ONE_URL_OTP\"}" "$KIND_EDGE_URL/api/v1/platform/auth/login")"
    [ "$code" = "200" ] && grn "platform sign-in through the kind edge" || red "sign-in through the kind edge answered $code"
  fi
else red "deploy/kind/up.sh failed"; tail -30 "$TMPD/kup.err" | sed 's/^/       /'; fi
kdown
kind get clusters 2>/dev/null | grep -qx adr006-p7 && red "cluster adr006-p7 still exists after down.sh" || grn "down.sh deleted the cluster"
finish P7-07
