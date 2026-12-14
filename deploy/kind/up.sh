#!/usr/bin/env bash
# On-prem proof on kind (ADR-006 Phase 7, P7-07, D-P7-7; p7-contract.md section 7).
#
#   ONE_URL_PASSWORD=... ONE_URL_OTP=<6 digits> [ONE_URL_USER=oneurl.officer] [ONE_URL_STATION_USER=oneurl.sho] \
#     bash deploy/kind/up.sh
#
# Creates (or reuses) the kind cluster adr006-p7 and installs, at the pinned versions below:
#   - Istio (istioctl, deploy/kind/istio.yaml): istiod + the ingress gateway; namespace policing runs with sidecar
#     injection and PeerAuthentication STRICT (deploy/manifests/overlays/onprem/mesh);
#   - Knative Serving + net-istio (release manifests), with knative-serving itself in the mesh (the activator and the
#     autoscaler reach the STRICT pods over mTLS);
#   - Postgres and Kafka (deploy/kind/infra/data.yaml, namespace policing-data);
#   - the OpenTelemetry collector and Jaeger (deploy/kind/infra/observability.yaml, namespace observability);
#   - the kind edge (deploy/kind/infra/edge.yaml).
# Builds the images of platform-api, platform-web, dopams-api and entity-registry-api from their production Dockerfiles,
# loads them into the node and applies their onprem overlays through deploy/kind/apps/<service> (the overlay plus the
# local-proof settings), then seeds the OTP officer as one-url-up.sh does (one-url-seed-user.cjs inside platform-api, and
# the officer's dopams actor row).
#
# Every secret (Postgres password, session secret, Ed25519 signing key, PII and fingerprint keys) is generated in this
# process and lives only in Kubernetes Secrets of the throwaway cluster; ONE_URL_PASSWORD / ONE_URL_OTP come from the
# caller's environment only. Nothing is written to the repository.
#
# Prints KIND_JAEGER_URL=http://127.0.0.1:<port> and KIND_OTLP_HTTP_URL=http://127.0.0.1:<port>, then
# KIND_EDGE_URL=http://127.0.0.1:<port> as the last line of stdout (everything else goes to stderr). Safe to run twice:
# a second run reuses the cluster, its ports and its secrets. deploy/kind/down.sh removes it all.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
log() { echo "kind-up: $*" >&2; }

# ---- pinned versions -------------------------------------------------------------------------------------------------
CLUSTER=adr006-p7
CTX="kind-$CLUSTER"
KIND_NODE_IMAGE="kindest/node:v1.31.4"
ISTIO_VERSION="1.24.3"                 # istioctl release; Knative 1.17 is tested against Istio 1.24
KNATIVE_VERSION="knative-v1.17.0"      # knative/serving and knative/net-istio releases
# The data and observability images are pinned in deploy/kind/infra/*.yaml (the same as the one-URL stack):
#   postgres:15.10-alpine, apache/kafka:3.8.1 (Kafka), jaegertracing/all-in-one:1.62.0 (Jaeger),
#   otel/opentelemetry-collector-contrib:0.117.0 (collector)
# sha256 of the release files; an empty pin is filled in from the first download and printed (trust on first use).
SHA_SERVING_CRDS="44da0af26bc92a220df44caf19b576bd1943461c8e73fee811f90fd87a188cb1"
SHA_SERVING_CORE="b4cf7529c1b21196193907db821c1fc6838e38c87050d6acd2ed2118e3ab99ce"
SHA_NET_ISTIO="955a3a2838917329df923c11711dba58eed6aad9844ec06e6605ab14bc56b2ef"
SERVICES=(platform-api platform-web dopams-api entity-registry-api)
NODE_EDGE_PORT=31080      # istio-ingressgateway http2 NodePort (deploy/kind/istio.yaml)
NODE_JAEGER_PORT=31686    # jaeger query NodePort (deploy/kind/infra/observability.yaml)
NODE_OTLP_PORT=31318      # otel-collector OTLP/HTTP NodePort

WORK="${ADR006_P7_WORK:-$HOME/.cache/adr006-p7}/kind"
mkdir -p "$WORK"
k() { kubectl --context "$CTX" "$@"; }

diag() {
  set +e
  log "---- diagnostics ----"
  k get ksvc -A >&2 2>&1
  k get pods -A -o wide >&2 2>&1
  local p
  for p in $(k -n policing get pods -o name 2>/dev/null); do
    echo "----- $p -----" >&2
    k -n policing describe "$p" 2>&1 | sed -n '/^Events:/,$p' | tail -15 >&2
    k -n policing logs "$p" -c user-container --tail 40 >&2 2>&1
  done
}
die() { log "ERROR: $*"; diag; exit 1; }

# ---- inputs (env only) -------------------------------------------------------------------------------------------------
export ONE_URL_USER="${ONE_URL_USER:-oneurl.officer}"
export ONE_URL_STATION_USER="${ONE_URL_STATION_USER:-oneurl.sho}"
[[ "$ONE_URL_USER" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || { log "ONE_URL_USER must match ^[A-Za-z0-9._-]{3,64}$"; exit 1; }
[[ "$ONE_URL_STATION_USER" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || { log "ONE_URL_STATION_USER must match ^[A-Za-z0-9._-]{3,64}$"; exit 1; }
[ "$ONE_URL_STATION_USER" != "$ONE_URL_USER" ] || { log "ONE_URL_STATION_USER must differ from ONE_URL_USER"; exit 1; }
# Without ONE_URL_PASSWORD and ONE_URL_OTP the cluster comes up without the journey officer (nobody can sign in).
SEED=1
if [ -z "${ONE_URL_PASSWORD:-}" ] && [ -z "${ONE_URL_OTP:-}" ]; then
  SEED=""; log "ONE_URL_PASSWORD / ONE_URL_OTP unset: no officer is seeded"
  ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
else
  pw="${ONE_URL_PASSWORD:-}"; [ "${#pw}" -ge 12 ] || { log "ONE_URL_PASSWORD must be set (at least 12 characters)"; exit 1; }
  [[ "${ONE_URL_OTP:-}" =~ ^[0-9]{6}$ ]] || { log "ONE_URL_OTP must be set to a 6-digit code"; exit 1; }
fi
export ONE_URL_PASSWORD ONE_URL_OTP

for c in docker kind kubectl node openssl curl shasum; do command -v "$c" >/dev/null || { log "$c not found"; exit 1; }; done
docker info >/dev/null 2>&1 || { log "docker engine not running"; exit 1; }
mem="$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)"
[ "${mem:-0}" -ge 8000000000 ] 2>/dev/null || log "warning: the Docker VM has $((${mem:-0} / 1048576)) MiB of memory; the proof wants 8 GiB or more"

# ---- downloads (cached in $WORK, checked against the pins) -------------------------------------------------------------
fetch() { # fetch <url> <file> <sha256 pin or empty>
  local url="$1" out="$WORK/$2" pin="$3" got
  if [ ! -s "$out" ]; then
    log "downloading $url"
    curl -fsSL --retry 4 --retry-delay 3 -o "$out.part" "$url" || { log "download failed: $url"; exit 1; }
    mv "$out.part" "$out"
  fi
  got="$(shasum -a 256 "$out" | awk '{print $1}')"
  if [ -n "$pin" ] && [ "$got" != "$pin" ]; then rm -f "$out"; log "sha256 mismatch for $2 (got $got, pinned $pin)"; exit 1; fi
  [ -n "$pin" ] || log "sha256 $2 = $got (not pinned)"
}
case "$(uname -s)" in Darwin) ios=osx ;; Linux) ios=linux ;; *) log "unsupported OS $(uname -s)"; exit 1 ;; esac
case "$(uname -m)" in arm64 | aarch64) iarch=arm64 ;; x86_64 | amd64) iarch=amd64 ;; *) log "unsupported arch $(uname -m)"; exit 1 ;; esac
ISTIO_TGZ="istioctl-$ISTIO_VERSION-$ios-$iarch.tar.gz"
ISTIO_BASE="https://github.com/istio/istio/releases/download/$ISTIO_VERSION"
ISTIOCTL="$WORK/istioctl-$ISTIO_VERSION/istioctl"
if [ ! -x "$ISTIOCTL" ]; then
  rm -f "$WORK/$ISTIO_TGZ" "$WORK/$ISTIO_TGZ.sha256"
  fetch "$ISTIO_BASE/$ISTIO_TGZ.sha256" "$ISTIO_TGZ.sha256" ""
  fetch "$ISTIO_BASE/$ISTIO_TGZ" "$ISTIO_TGZ" "$(awk '{print $1}' "$WORK/$ISTIO_TGZ.sha256")"
  mkdir -p "$WORK/istioctl-$ISTIO_VERSION"
  tar -xzf "$WORK/$ISTIO_TGZ" -C "$WORK/istioctl-$ISTIO_VERSION"
fi
"$ISTIOCTL" version --remote=false 2>/dev/null | grep -q "$ISTIO_VERSION" || { log "istioctl is not $ISTIO_VERSION"; exit 1; }
KN_SERVING="https://github.com/knative/serving/releases/download/$KNATIVE_VERSION"
KN_NET_ISTIO="https://github.com/knative/net-istio/releases/download/$KNATIVE_VERSION"
fetch "$KN_SERVING/serving-crds.yaml" "serving-crds-$KNATIVE_VERSION.yaml" "$SHA_SERVING_CRDS"
fetch "$KN_SERVING/serving-core.yaml" "serving-core-$KNATIVE_VERSION.yaml" "$SHA_SERVING_CORE"
fetch "$KN_NET_ISTIO/net-istio.yaml" "net-istio-$KNATIVE_VERSION.yaml" "$SHA_NET_ISTIO"

# ---- the cluster ---------------------------------------------------------------------------------------------------------
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  log "reusing kind cluster $CLUSTER"
else
  p1="$(free_port)"; p2="$(free_port)"; while [ "$p2" = "$p1" ]; do p2="$(free_port)"; done
  p3="$(free_port)"; while [ "$p3" = "$p1" ] || [ "$p3" = "$p2" ]; do p3="$(free_port)"; done
  cfg="$WORK/cluster.yaml"
  cat >"$cfg" <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    image: $KIND_NODE_IMAGE
    extraPortMappings:
      - {containerPort: $NODE_EDGE_PORT, hostPort: $p1, listenAddress: "127.0.0.1", protocol: TCP}
      - {containerPort: $NODE_JAEGER_PORT, hostPort: $p2, listenAddress: "127.0.0.1", protocol: TCP}
      - {containerPort: $NODE_OTLP_PORT, hostPort: $p3, listenAddress: "127.0.0.1", protocol: TCP}
EOF
  log "creating kind cluster $CLUSTER ($KIND_NODE_IMAGE)"
  kind create cluster --name "$CLUSTER" --config "$cfg" --wait 180s >&2 || { log "kind create cluster failed"; exit 1; }
fi
NODE="$CLUSTER-control-plane"
host_port() { docker port "$NODE" "$1/tcp" 2>/dev/null | head -1 | sed 's/.*://'; }
EDGE_PORT="$(host_port $NODE_EDGE_PORT)"; JAEGER_PORT="$(host_port $NODE_JAEGER_PORT)"; OTLP_PORT="$(host_port $NODE_OTLP_PORT)"
[ -n "$EDGE_PORT" ] && [ -n "$JAEGER_PORT" ] && [ -n "$OTLP_PORT" ] || { log "the node publishes no host ports; run deploy/kind/down.sh and retry"; exit 1; }
k get nodes >/dev/null || { log "kubectl cannot reach context $CTX"; exit 1; }

# ---- the application images (built while the platform installs nothing yet: builds are the long pole) ------------------
tag_var() { printf 'TAG_%s' "${1//-/_}"; }   # bash 3.2 (macOS): no associative arrays
tag_of() { local v; v="$(tag_var "$1")"; printf '%s' "${!v}"; }
for s in "${SERVICES[@]}"; do
  ok=""
  for attempt in 1 2 3; do
    log "building $s (Dockerfile.$s, attempt $attempt)"
    if DOCKER_BUILDKIT=1 docker build -q --provenance=false -f "Dockerfile.$s" -t "dev.local/$s:build" . >&2; then ok=1; break; fi
    sleep $((attempt * 5))
  done
  [ -n "$ok" ] || die "image build failed: $s"
  id="$(docker image inspect -f '{{.Id}}' "dev.local/$s:build")"; id="${id#sha256:}"
  t="${id:0:12}"; printf -v "$(tag_var "$s")" '%s' "$t"
  docker tag "dev.local/$s:build" "dev.local/$s:$t"
  if ! kind load docker-image "dev.local/$s:$t" --name "$CLUSTER" >&2; then
    log "kind load failed for $s; importing through ctr"
    docker save "dev.local/$s:$t" | docker exec -i "$NODE" ctr --namespace=k8s.io images import --digests --snapshotter=overlayfs - >&2 \
      || die "could not load dev.local/$s:$t into the node"
  fi
done

# ---- Istio -------------------------------------------------------------------------------------------------------------------
log "installing Istio $ISTIO_VERSION"
"$ISTIOCTL" install -y --context "$CTX" -f deploy/kind/istio.yaml >&2 || die "istioctl install failed"
k -n istio-system rollout status deploy/istiod --timeout=300s >&2 || die "istiod not ready"
k -n istio-system rollout status deploy/istio-ingressgateway --timeout=300s >&2 || die "istio-ingressgateway not ready"

# ---- Knative Serving + net-istio -----------------------------------------------------------------------------------------
log "installing Knative Serving and net-istio ($KNATIVE_VERSION)"
k apply -f "$WORK/serving-crds-$KNATIVE_VERSION.yaml" >&2
for _ in $(seq 1 30); do   # a fresh CRD has no status yet, and `wait` errors on that instead of waiting
  k wait --for=condition=Established crd/services.serving.knative.dev --timeout=60s >/dev/null 2>&1 && break; sleep 2
done
k create namespace knative-serving --dry-run=client -o yaml | k apply -f - >&2
k label namespace knative-serving istio-injection=enabled --overwrite >&2
applied=""
for attempt in 1 2 3 4 5; do   # the webhooks come up with the first apply; later objects may need a second pass
  if k apply -f "$WORK/serving-core-$KNATIVE_VERSION.yaml" >&2 && k apply -f "$WORK/net-istio-$KNATIVE_VERSION.yaml" >&2; then applied=1; break; fi
  sleep $((attempt * 6))
done
[ -n "$applied" ] || die "Knative manifests did not apply"
k -n knative-serving patch configmap/config-network --type merge \
  -p '{"data":{"ingress-class":"istio.ingress.networking.knative.dev"}}' >&2
for d in activator autoscaler controller webhook net-istio-controller net-istio-webhook; do
  k -n knative-serving rollout status "deploy/$d" --timeout=300s >&2 || die "knative-serving/$d not ready"
done

# ---- namespaces, mesh policy, data, observability, edge ---------------------------------------------------------------
log "applying the onprem mesh (namespace policing: injection, PeerAuthentication STRICT, NetworkPolicy, AuthorizationPolicy)"
k apply -k deploy/manifests/overlays/onprem/mesh >&2 || die "onprem mesh did not apply"
k create namespace policing-data --dry-run=client -o yaml | k apply -f - >&2
k create namespace observability --dry-run=client -o yaml | k apply -f - >&2

# put_secret_once <ns> <name>: the value on stdin; an existing Secret is kept (a second run reuses the first run's values)
put_secret_once() {
  local ns="$1" name="$2"
  if k -n "$ns" get secret "$name" >/dev/null 2>&1; then cat >/dev/null; return 0; fi
  k -n "$ns" create secret generic "$name" --from-file=value=/dev/stdin >/dev/null || die "creating Secret $ns/$name failed"
}
openssl rand -hex 24 | tr -d '\n' | put_secret_once policing-data postgres-password
PG_PW="$(k -n policing-data get secret postgres-password -o jsonpath='{.data.value}' | base64 -d)"
[ -n "$PG_PW" ] || die "Secret policing-data/postgres-password is empty"

log "starting Postgres and Kafka (namespace policing-data)"
k apply -f deploy/kind/infra/data.yaml >&2 || die "data tier did not apply"
log "starting the collector and Jaeger (namespace observability)"
k -n observability create configmap otel-collector-config --from-file=config.local.yaml=deploy/otel-collector/config.local.yaml \
  --dry-run=client -o yaml | k apply -f - >&2
k apply -f deploy/kind/infra/observability.yaml >&2 || die "observability did not apply"
k apply -f deploy/kind/infra/edge.yaml >&2 || die "kind edge did not apply"
k apply -f deploy/kind/infra/direct-mesh.yaml >&2 || die "direct mesh Services did not apply"

# ---- application secrets (names from the onprem overlays; values generated here, never printed) -----------------------
log "creating the application secrets"
PG_HOST="postgres.policing-data.svc.cluster.local:5432"
printf 'postgres://postgres:%s@%s/platform' "${PG_PW}" "$PG_HOST" | put_secret_once policing platform-database-url
printf 'postgres://postgres:%s@%s/dopams' "${PG_PW}" "$PG_HOST" | put_secret_once policing dopams-database-url
printf 'postgres://postgres:%s@%s/entity_registry' "${PG_PW}" "$PG_HOST" | put_secret_once policing entity-registry-database-url
openssl rand -hex 32 | tr -d '\n' | put_secret_once policing platform-session-secret
if ! k -n policing get secret platform-token-signing-key >/dev/null 2>&1; then
  key="$(node scripts/generate-platform-signing-key.mjs --kid kind-local 2>/dev/null)" \
    || die "could not generate the platform signing key (npm ci at the repo root installs jose)"
  printf '%s' "$key" | put_secret_once policing platform-token-signing-key; unset key
fi
# no bootstrap admin on kind (empty values: admin-bootstrap.ts skips); the journey officer is seeded below
printf '' | put_secret_once policing platform-admin-bootstrap-password
printf '' | put_secret_once policing platform-admin-totp-secret
if ! k -n policing get secret kavach-service-client-secret-hash >/dev/null 2>&1; then
  # KAVACH_SERVICE_CLIENT_ID is set by the base, so the hash must be an argon2id hash; of a random secret nobody keeps
  h="$(node -e 'require("argon2").hash(require("crypto").randomBytes(32).toString("hex"),{type:2}).then(h=>process.stdout.write(h))')" \
    || die "could not hash the kavach client secret (npm ci at the repo root installs argon2)"
  printf '%s' "$h" | put_secret_once policing kavach-service-client-secret-hash; unset h
fi
openssl rand -hex 32 | tr -d '\n' | put_secret_once policing dopams-jwt-secret
openssl rand -hex 32 | tr -d '\n' | put_secret_once policing dopams-pii-encryption-key
openssl rand -hex 32 | tr -d '\n' | put_secret_once policing entity-fingerprint-key
printf '' | put_secret_once policing openai-api-key
printf '' | put_secret_once policing dopams-openai-model
# plain-http JWKS is accepted only on a single-label host (packages/authz isAllowedJwksUrl, NODE_ENV=development), and
# Knative's cluster-local route does not answer a bare "platform-api" host. The headless platform-api-direct
# (deploy/kind/infra/direct-mesh.yaml) is a single-label name in namespace policing that reaches the pods over mTLS.
k -n policing create secret generic platform-token-jwks-url \
  --from-file=value=<(printf 'http://platform-api-direct:8080/api/v1/platform/.well-known/jwks.json') --dry-run=client -o yaml \
  | k apply -f - >/dev/null || die "Secret platform-token-jwks-url"
# the OTP officers (kind layer of platform-api): refreshed every run; a change restarts platform-api's pods
otp_users="$ONE_URL_USER,$ONE_URL_STATION_USER"
cur_users="$(k -n policing get secret kind-platform-otp -o jsonpath='{.data.users}' 2>/dev/null | base64 -d 2>/dev/null || true)"
cur_code="$(k -n policing get secret kind-platform-otp -o jsonpath='{.data.code}' 2>/dev/null | base64 -d 2>/dev/null || true)"
otp_changed=""
if [ -z "$SEED" ] && [ -n "$cur_code" ]; then
  log "keeping the OTP Secret (no officer requested)"
elif [ "$cur_users" != "$otp_users" ] || [ "$cur_code" != "$ONE_URL_OTP" ]; then
  otp_changed=1
  k -n policing create secret generic kind-platform-otp --from-file=users=<(printf '%s' "$otp_users") \
    --from-file=code=<(printf '%s' "$ONE_URL_OTP") --dry-run=client -o yaml | k apply -f - >/dev/null || die "Secret kind-platform-otp"
fi
unset cur_code

log "waiting for Postgres, Kafka, the collector and Jaeger"
k -n policing-data rollout status statefulset/postgres --timeout=600s >&2 || die "postgres not ready"
k -n policing-data rollout status statefulset/kafka --timeout=600s >&2 || die "kafka not ready"
k -n observability rollout status deploy/jaeger --timeout=300s >&2 || die "jaeger not ready"
k -n observability rollout status deploy/otel-collector --timeout=300s >&2 || die "otel-collector not ready"

# ---- the four Knative Services (onprem overlays through deploy/kind/apps) ----------------------------------------------
apply_svc() {
  local s="$1" t; t="$(tag_of "$1")"
  log "applying $s (dev.local/$s:$t)"
  kubectl kustomize "deploy/kind/apps/$s" | sed "s#image: dev.local/$s:kind\$#image: dev.local/$s:$t#" | k apply -f - >&2 \
    || die "applying $s failed"
}
wait_svc() { log "waiting for ksvc $1"; k -n policing wait "ksvc/$1" --for=condition=Ready --timeout=900s >&2 || die "ksvc $1 not Ready"; }
# the APIs first: nginx in platform-web resolves every upstream name when it starts, and a Knative Service's name exists
# only once its route is ready
for s in platform-api dopams-api entity-registry-api; do apply_svc "$s"; done
if [ -n "$otp_changed" ]; then k -n policing delete pods -l serving.knative.dev/service=platform-api --wait=false >/dev/null 2>&1 || true; fi
for s in platform-api dopams-api entity-registry-api; do wait_svc "$s"; done
apply_svc platform-web
wait_svc platform-web

# ---- the journey officer (as one-url-up.sh): platform user, roles and posting; the dopams actor row ------------------
if [ -n "$SEED" ]; then
pod=""
for _ in $(seq 1 60); do
  pod="$(k -n policing get pods -l serving.knative.dev/service=platform-api -o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{if eq .status.phase "Running"}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}{{end}}' | head -1)"
  [ -n "$pod" ] && k -n policing wait "pod/$pod" --for=condition=Ready --timeout=10s >/dev/null 2>&1 && break
  pod=""; sleep 5
done
[ -n "$pod" ] || die "no ready platform-api pod"
log "seeding platform users $ONE_URL_USER and $ONE_URL_STATION_USER (in $pod)"
{ node -e 'for (const v of ["ONE_URL_USER","ONE_URL_PASSWORD","ONE_URL_STATION_USER"]) console.log(`process.env.${v}=${JSON.stringify(process.env[v])};`)'
  cat deploy/docker-compose/one-url-seed-user.cjs; } \
  | k -n policing exec -i "$pod" -c user-container -- sh -c 'cd /app && exec node -' >&2 || die "seeding the platform users failed"
printf '%s\n' "INSERT INTO user_account (username, full_name) VALUES (:'u', 'One-URL Officer') ON CONFLICT (username) DO NOTHING;" \
  | k -n policing-data exec -i postgres-0 -- psql -U postgres -d dopams -X -q -v ON_ERROR_STOP=1 -v u="$ONE_URL_USER" >&2 \
  || die "creating the dopams actor for $ONE_URL_USER failed"
fi

# ---- the edge, Jaeger and the collector answer on their loopback ports ---------------------------------------------------
EDGE="http://127.0.0.1:$EDGE_PORT"
code=""
for _ in $(seq 1 90); do
  code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$EDGE/api/v1/platform/health" || true)"
  [ "$code" = "200" ] && break; sleep 2
done
[ "$code" = "200" ] || die "the kind edge $EDGE/api/v1/platform/health answered '$code'"
code=""
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$JAEGER_PORT/api/services" || true)"
  [ "$code" = "200" ] && break; sleep 2
done
[ "$code" = "200" ] || die "Jaeger http://127.0.0.1:$JAEGER_PORT/api/services answered '$code'"
code=""
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"resourceSpans":[]}' \
    "http://127.0.0.1:$OTLP_PORT/v1/traces" || true)"
  [ "$code" = "200" ] && break; sleep 2
done
[ "$code" = "200" ] || die "the collector http://127.0.0.1:$OTLP_PORT/v1/traces answered '$code'"

log "kind stack ready"
echo "KIND_JAEGER_URL=http://127.0.0.1:$JAEGER_PORT"
echo "KIND_OTLP_HTTP_URL=http://127.0.0.1:$OTLP_PORT"
echo "KIND_EDGE_URL=$EDGE"
