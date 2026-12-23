#!/usr/bin/env bash
# Shared helpers for the ADR-006 Phase 7 oracles. Sourced by p7-*.sh and the agent helpers; run by the DRIVER, outside
# the model. The contract the oracles test is checks/p7-contract.md.
set -uo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 2
PIPE=docs/spec/pipeline-adr006-p7
P7=docs/spec/adr006-p7
P6C=docs/spec/pipeline-adr006-p6/checks
P5C=docs/spec/pipeline-adr006-p5/checks
CAT=packages/api-integrations/src/platform-catalogue
KIT=tools/platform-conformance-kit
# Docker Desktop on this machine shares $HOME but not the session temp dirs: everything mounted into a container lives here.
WORK="${ADR006_P7_WORK:-$HOME/.cache/adr006-p7}"; mkdir -p "$WORK"
# BASE: tag created before --execute (see README). Scope checks diff against it, so per-phase commits are covered.
BASE="$(git rev-parse -q --verify adr006-p7-base 2>/dev/null || git rev-parse HEAD)"
fail=0
TMPD="$(mktemp -d "$WORK/run.XXXXXX")"; DOCKER_OBJS=(); DOCKER_NET=""; PG_CONTAINER=""
cleanup(){
  local c; for c in "${DOCKER_OBJS[@]:-}"; do [ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1; done
  [ -n "$PG_CONTAINER" ] && docker rm -f "$PG_CONTAINER" >/dev/null 2>&1
  [ -n "$DOCKER_NET" ] && docker network rm "$DOCKER_NET" >/dev/null 2>&1
  [ -n "$TMPD" ] && pkill -f "$TMPD/" >/dev/null 2>&1   # never leave a probe process holding a port
  rm -rf "$TMPD"
}
trap cleanup EXIT
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
run(){ local label="$1"; shift; if "$@" >"$TMPD/out" 2>&1; then grn "$label"; else red "$label"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi; }
finish(){ echo "== $([ $fail -eq 0 ] && echo "GREEN — $1 exit-criteria met" || echo "RED — $1 not complete") =="; exit $fail; }
# src_grep <regex> <pathspec...>: non-test source in the working tree (tracked + untracked).
NOTEST=(':!**/__tests__/**' ':!**/*.test.*' ':!**/*.spec.*' ':!**/test/**' ':!**/tests/**' ':!**/node_modules/**' ':!**/dist/**' ':!docs/**')
src_grep(){ local re="$1"; shift; git grep -nE --untracked -e "$re" -- "$@" "${NOTEST[@]}" 2>/dev/null; }
src_has(){ local label="$1" re="$2"; shift 2; [ -n "$(src_grep "$re" "$@" | head -1)" ] && grn "$label" || red "$label (no /$re/ in $*)"; }
src_lacks(){ local label="$1" re="$2" hits; shift 2; hits="$(src_grep "$re" "$@" | head -3)"; [ -z "$hits" ] && grn "$label" || red "$label: $hits"; }
test_has(){ local label="$1" re="$2" hits; shift 2; hits="$(git grep -lE --untracked -e "$re" -- "$@" 2>/dev/null | grep -E '(__tests__/|\.test\.|/tests?/|test_[^/]*\.py$)' | head -1)"; [ -n "$hits" ] && grn "$label ($hits)" || red "$label (no test matches /$re/ in $*)"; }

# ---- scope (contract section 0) ----
NODE_APIS=(platform-api dopams-api forensic-api social-media-api kavach-api case-fir-api entity-registry-api read-side-api)
DEPLOYABLES=("${NODE_APIS[@]}" kavach-analytics platform-web dopams-ui forensic-ui social-media-ui kavach-ui cctns-simulator)
mig_dir(){ [ "$1" = platform-api ] && echo apps/platform-api/src/migrations || echo "apps/$1/migrations"; }
dockerfile_of(){ case "$1" in kavach-analytics) echo Dockerfile.analytics;; *) echo "Dockerfile.$1";; esac; }

# ---- monorepo workspaces ----
ws_green(){ local w; for w in "$@"; do
  [ -n "$(jq -r '.scripts.typecheck // empty' "$w/package.json" 2>/dev/null)" ] && run "$w typecheck" npm --workspace "$w" run -s typecheck
  # One re-run of a RED full suite (operator amendment carried from P2-P6: load flakes after image builds); printed.
  if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w tests (full suite)"
  else
    local first; first="$(grep -E '^ *(FAIL|×) ' "$TMPD/out" | head -4 | tr -s ' ' | tr '\n' ';')"
    if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w tests (full suite) GREEN on retry — FLAKY first run: ${first:-see log}"
    else red "$w tests (full suite)"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi
  fi
done; return $fail; }
pkg_build(){ local p; for p in packages/shared packages/authz packages/api-integrations packages/api-core; do
  [ -n "$(jq -r '.scripts.build // empty' "$p/package.json" 2>/dev/null)" ] && run "$p build" npm --workspace "$p" run -s build; done; }
changed(){ { git diff --name-only "$BASE" -- "$@"; git ls-files --others --exclude-standard -- "$@"; } | sort -u; }

# ---- oracle integrity (the phase agent must not edit the checks) ----
oracle_guard(){
  ( cd "$PIPE/checks" && shasum -a 256 -c oracle.sha256 >/dev/null 2>&1 ) && grn "oracle files match oracle.sha256" || red "oracle files changed (checks/ tampered)"
  if git ls-files --error-unmatch "$PIPE/checks/oracle.sha256" >/dev/null 2>&1; then
    git diff --quiet HEAD -- "$PIPE" && grn "pipeline dir clean vs HEAD" || red "uncommitted edits under $PIPE"
    local c bad=""; for c in $(git log --diff-filter=M --format=%H -- "$PIPE/checks/oracle.sha256"); do
      git log -1 --format=%s "$c" | grep -q '^adr006-p7 oracle amendment (operator):' || bad="$bad $c"
      [ -z "$(git show --name-only --format= "$c" | grep -v '^docs/spec/')" ] || bad="$bad $c"
    done
    [ -z "$bad" ] && grn "oracle.sha256 changed only by operator amendments" || red "oracle.sha256 modified outside an operator amendment:$bad"
  fi
}
MIG_PATHS=('apps/*/migrations/*' 'apps/platform-api/src/migrations/*' 'apps/*/src/migrations/*' 'domains/*/migrations/*' 'packages/*/migrations/*')
frozen_guard(){
  local cf mig
  cf="$(changed "$CAT")"
  [ -z "$cf" ] && grn "platform catalogues untouched (G-P7-001)" || red "platform catalogue files changed (G-P7-001): $cf"
  run "catalogue check" node scripts/check-platform-catalogue.mjs
  mig="$(git diff --name-status "$BASE" -- "${MIG_PATHS[@]}" | grep -vE '^A[[:space:]]' | head -5)"
  [ -z "$mig" ] && grn "no existing migration edited, renamed or deleted (G-P7-002)" || red "existing migration files changed (G-P7-002): $mig"
}
secret_guard(){
  local hits
  hits="$(git diff "$BASE" -- . ':!**/__tests__/**' ':!**/*.test.*' ':!**/test/**' ':!**/fixtures/**' ':!docs/**' | grep -E '^\+' | grep -E '"d"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]{30,}"|BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY|"private_key"[[:space:]]*:' | head -3)"
  [ -z "$hits" ] && grn "no private key / service-account key literal added (G-P7-005)" || red "key literal added: $hits"
  hits="$(git diff "$BASE" -- deploy .github scripts | grep -E '^\+' | grep -E 'postgres(ql)?://[^:/@ ]+:[^@ $]{3,}@' | grep -vE '://[^:]+:(oracle|postgres|test-[^@]*|\$\{[^}]+\})@' | head -3)"
  [ -z "$hits" ] && grn "no database URL with a real password added (G-P7-005)" || red "database URL with a password added: $hits"
  hits="$(git diff "$BASE" -- .github | grep -E '^\+' | grep -E 'credentials_json|GCP_SA_KEY|service_account_key' | head -3)"
  [ -z "$hits" ] && grn "no JSON service-account key in workflows (WIF only)" || red "workflow uses a service-account key: $hits"
}
# Free Docker VM disk in GB (the VM's root, which holds images, volumes and build cache).
disk_guard(){ local need="${1:-15}" free
  free="$(docker run --rm alpine df -Pk / 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}')"
  [ -n "$free" ] && [ "$free" -ge "$need" ] && grn "docker disk: ${free} GB free (need ${need})" \
    || { red "docker disk: ${free:-?} GB free, need ${need} GB (operator: docker system prune / grow the VM disk)"; return 1; }; }

# ---- docker ----
docker_ok(){ docker info >/dev/null 2>&1 && grn "docker available" || { red "docker not running"; return 1; }; }
net_up(){ DOCKER_NET="adr006-p7-net-$$"; docker network create "$DOCKER_NET" >/dev/null || { red "docker network create"; return 1; }; }
img_build(){ local tag="$1" df="$2" ctx="$3"; shift 3
  if DOCKER_BUILDKIT=1 docker build -q -f "$df" -t "$tag" "$@" "$ctx" >"$TMPD/build.${tag//[:\/]/_}.log" 2>&1; then grn "image builds: $df"; else red "image build failed: $df"; tail -25 "$TMPD/build.${tag//[:\/]/_}.log" | sed 's/^/       /'; return 1; fi; }
ctr_run(){ local n="$1"; shift; DOCKER_OBJS+=("$n"); docker run -d --name "$n" "$@" >"$TMPD/run.$n.log" 2>&1 || { red "docker run $n: $(tail -2 "$TMPD/run.$n.log")"; return 1; }; }
host_port(){ docker port "$1" "${2:-8080}/tcp" | head -1 | sed 's/.*://'; }
wait_http(){ local url="$1" i; for i in $(seq 1 "${2:-60}"); do curl -sk -o /dev/null "$url" && return 0; sleep 1; done; return 1; }
free_port(){ node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
PG_IMAGE="${ADR006_PG_IMAGE:-postgres:16-alpine}"
SUITE_PG_IMAGE="${ADR006_SUITE_PG_IMAGE:-timescale/timescaledb-ha:pg16}"  # P5 default: the domain migrations need postgis, ltree, pg_trgm, vector
pg_up(){
  [ -n "${PG_CONTAINER:-}" ] && docker inspect "$PG_CONTAINER" >/dev/null 2>&1 && return 0   # one Postgres per oracle run
  local img="${1:-$PG_IMAGE}"; PG_CONTAINER="adr006-p7-pg-$$"; PG_PORT="$(free_port)"
  docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=oracle -e POSTGRES_USER=postgres -p "127.0.0.1:$PG_PORT:5432" "$img" >/dev/null 2>"$TMPD/pg.err" \
    || { red "docker run $img failed: $(head -2 "$TMPD/pg.err")"; return 1; }
  local i; for i in $(seq 1 60); do docker exec "$PG_CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  sleep 1; PG_BASE="postgres://postgres:oracle@127.0.0.1:$PG_PORT"; grn "throwaway postgres up ($img)"
}
psql_c(){ docker exec -i "$PG_CONTAINER" psql -U postgres -h 127.0.0.1 -v ON_ERROR_STOP=1 -qtA "$@"; }
# Jaeger all-in-one as the span sink: OTLP HTTP 4318 + gRPC 4317 in, query API 16686 out.
JAEGER_IMAGE=jaegertracing/all-in-one:1.62.0
jaeger_up(){ local n="adr006-p7-jaeger-$$"
  ctr_run "$n" ${DOCKER_NET:+--network "$DOCKER_NET" --network-alias jaeger} -p 127.0.0.1::4318 -p 127.0.0.1::4317 -p 127.0.0.1::16686 "$JAEGER_IMAGE" || return 1
  JAEGER_URL="http://127.0.0.1:$(host_port "$n" 16686)"; OTLP_HTTP_URL="http://127.0.0.1:$(host_port "$n" 4318)"; OTLP_GRPC_HOSTPORT="127.0.0.1:$(host_port "$n" 4317)"
  wait_http "$JAEGER_URL/api/services" 60 && grn "jaeger up ($JAEGER_IMAGE)" || { red "jaeger did not answer"; return 1; }
  export JAEGER_URL OTLP_HTTP_URL OTLP_GRPC_HOSTPORT; }
# Single-node Kafka (KRaft) on a loopback port, auto-create on (the probes' own topics).
KAFKA_IMAGE=apache/kafka:3.8.1
kafka_up(){ local n="adr006-p7-kafka-$$" port; port="$(free_port)"
  ctr_run "$n" -p "127.0.0.1:$port:9094" -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
    -e KAFKA_LISTENERS=INTERNAL://:19092,HOST://:9094,CONTROLLER://:9093 -e KAFKA_ADVERTISED_LISTENERS="INTERNAL://localhost:19092,HOST://127.0.0.1:$port" \
    -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=INTERNAL:PLAINTEXT,HOST:PLAINTEXT,CONTROLLER:PLAINTEXT -e KAFKA_INTER_BROKER_LISTENER_NAME=INTERNAL \
    -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
    -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=true \
    -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 "$KAFKA_IMAGE" || return 1
  local i; for i in $(seq 1 90); do docker exec "$n" /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server localhost:19092 >/dev/null 2>&1 && break; sleep 1; done
  KAFKA_BROKERS="127.0.0.1:$port"; export KAFKA_BROKERS; grn "kafka up ($KAFKA_IMAGE)"; }

# ---- domain API suites (carried from P5): one fresh migrated (+ seeded) database per API, Kafka for the suites that read it.
url_var(){ case "$1" in dopams) echo DOPAMS_DATABASE_URL;; forensic) echo FORENSIC_DATABASE_URL;; social-media) echo SM_DATABASE_URL;; case-fir) echo CCTNS_DATABASE_URL;; entity-registry) echo ENTITY_DATABASE_URL;; read-side) echo READSIDE_DATABASE_URL;; esac; }
mig_prefix(){ case "$1" in dopams) echo DOPAMS;; forensic) echo FORENSIC;; social-media) echo SM;; case-fir) echo CCTNS;; entity-registry) echo ENTITY;; read-side) echo READSIDE;; esac; }
no_seed(){ case "$1" in case-fir|entity-registry|read-side) return 0;; *) return 1;; esac; }
# api_green <app...> with app in: platform kavach dopams forensic social-media case-fir entity-registry read-side
api_green(){ local a db v url; for a in "$@"; do
  case "$a" in platform|kavach) ws_green "apps/$a-api"; continue;; esac
  pg_up "$SUITE_PG_IMAGE" || return 1
  [ -n "${KAFKA_BROKERS:-}" ] || kafka_up || return 1
  db="${a//-/_}"; v="$(url_var "$a")"; url="$PG_BASE/$db"   # the real names: the domain grants.sql accept only these
  psql_c -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1
  psql_c -d postgres -c "CREATE DATABASE \"$db\"" >/dev/null || { red "createdb $db"; continue; }
  run "migrate $a" env DATABASE_SSL=false NODE_ENV=test "$v=$url" "$(mig_prefix "$a")_MIGRATOR_DATABASE_URL=" npm --workspace "apps/$a-api" run -s migrate || continue
  no_seed "$a" || run "seed $a" env DATABASE_SSL=false NODE_ENV=test "$v=$url" npm --workspace "apps/$a-api" run -s seed
  ( export DATABASE_SSL=false "$v=$url" KAFKA_BROKERS; ws_green "apps/$a-api" ) || fail=1
done; return $fail; }

# ---- dockerised tools (pinned; nothing installed on the host) ----
COLLECTOR_IMAGE=otel/opentelemetry-collector-contrib:0.117.0
KUBECONFORM_IMAGE=ghcr.io/yannh/kubeconform:v0.6.7-alpine
ACTIONLINT_IMAGE=rhysd/actionlint:1.7.4
CRD_SCHEMAS='https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'
otelcol_validate(){ local cfg="$1"; shift
  docker run --rm -v "$ROOT/deploy/otel-collector:/cfg:ro" "$@" "$COLLECTOR_IMAGE" validate --config "/cfg/$(basename "$cfg")"; }
kubeconform_dir(){ docker run --rm -v "$1:/m:ro" "$KUBECONFORM_IMAGE" -strict -summary -schema-location default -schema-location "$CRD_SCHEMAS" /m; }
actionlint_repo(){ docker run --rm -v "$ROOT:/repo:ro" -w /repo "$ACTIONLINT_IMAGE" -no-color; }

# ---- conformance kit (P6) ----
kit_install(){ [ -f "$KIT/package-lock.json" ] || { red "$KIT/package-lock.json missing"; return 1; }
  run "kit dependencies install from its own lockfile" bash -c "cd \"$KIT\" && npm ci --no-audit --no-fund --loglevel=error"; }
kit_eval(){ local label="$1" man="$2" exp="$3" only="$4" rc
  ( cd "$ROOT" && node "$KIT/run.mjs" --manifest "$man" --only "$only" ) >"$TMPD/kit.out" 2>"$TMPD/kit.err"; rc=$?
  if node "$P6C/_kitcheck.mjs" --expect "$exp" --only "$only" --exit "$rc" --label "$label" <"$TMPD/kit.out"; then :; else fail=1
    tail -5 "$TMPD/kit.err" | sed 's/^/       stderr: /'; fi; }
PUBSUB_IMAGE=gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators
pubsub_up(){ [ -n "${PUBSUB_EMULATOR_HOST:-}" ] && return 0
  local n="adr006-p7-pubsub-$$" port; port="$(free_port)"
  ctr_run "$n" -p "127.0.0.1:$port:8085" "$PUBSUB_IMAGE" gcloud beta emulators pubsub start --host-port=0.0.0.0:8085 --project=adr006-p7-oracle || return 1
  wait_http "http://127.0.0.1:$port/" 90 || { red "pubsub emulator did not answer"; return 1; }
  export PUBSUB_EMULATOR_HOST="127.0.0.1:$port" PUBSUB_PROJECT_ID=adr006-p7-oracle; grn "pubsub emulator up"; }

# ---- one-URL stack (P7-04, P7-09) ----
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
COMPOSE="docker compose -p policing-one-url -f deploy/docker-compose/one-url.yml"
stack_up(){ # -> EDGE_URL JAEGER_URL OTLP_HTTP_URL KAFKA_BROKERS (printed by the up script)
  export IQW_REPO="${IQW_REPO:-$HOME/compliant-parser}" KB_REPO="${KB_REPO:-$HOME/Generic-RAG-app}"
  export ONE_URL_USER="oneurl.officer" ONE_URL_STATION_USER="oneurl.sho"
  export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
  export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
  bash "$DOWN" >"$TMPD/down.log" 2>&1 || true
  local TO; TO="$(command -v timeout || command -v gtimeout || true)"
  if ${TO:+$TO 3600} bash "$UP" >"$TMPD/up.log" 2>"$TMPD/up.err" </dev/null; then
    EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
    JAEGER_URL="$(grep -E '^JAEGER_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^JAEGER_URL=//')"
    OTLP_HTTP_URL="$(grep -E '^OTLP_HTTP_URL=http://127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^OTLP_HTTP_URL=//')"
    KAFKA_BROKERS="$(grep -E '^KAFKA_BROKERS=127\.0\.0\.1:[0-9]+$' "$TMPD/up.log" | tail -1 | sed 's/^KAFKA_BROKERS=//')"
    [ -n "$EDGE_URL" ] && grn "one-URL stack up, EDGE_URL=$EDGE_URL" || red "up script did not print EDGE_URL=<origin> last"
    [ -n "$JAEGER_URL" ] && grn "up script printed JAEGER_URL" || red "up script did not print JAEGER_URL=http://127.0.0.1:<port>"
    [ -n "$OTLP_HTTP_URL" ] && grn "up script printed OTLP_HTTP_URL" || red "up script did not print OTLP_HTTP_URL=http://127.0.0.1:<port>"
    export EDGE_URL JAEGER_URL OTLP_HTTP_URL KAFKA_BROKERS
  else red "one-url-up.sh failed"; tail -30 "$TMPD/up.err" | sed 's/^/       /'; EDGE_URL=""; return 1; fi; }
stack_down(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true
  # the stack is gone: drop its exported addresses so later checks (P7-09 aggregate children) start their own
  unset EDGE_URL JAEGER_URL OTLP_HTTP_URL KAFKA_BROKERS
  local left; left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
  [ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"; }
