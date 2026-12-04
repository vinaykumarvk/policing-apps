#!/usr/bin/env bash
# health-report.sh [--quiet] — bundle health (LLD FR-007 §10; TC-007-10, TC-007-29). Exit 1 if any service is not ready
# or if any service other than kavach-proxy publishes a host port.
# Prints per service: docker state/health, /ready or /health JSON + HTTP status (probed INSIDE the network — nothing is
# published), the published-port check (scripts/check-published-ports.mjs, LLD FR-015 WP-7), listening host ports owned
# by Docker (ss -ltnp: only 80 and 443), Kafka topics, MinIO buckets, kavach-db extensions + TimescaleDB licence
# (AT-FR015-16), and the latest 5 query outcomes.
set -uo pipefail
cd "$(dirname "$0")"
QUIET=0; [ "${1:-}" = "--quiet" ] && QUIET=1
fail=0
say(){ [ "$QUIET" = 1 ] || echo "$*"; }
bad(){ echo "NOT READY $*"; fail=1; }

probe(){ # probe <service> <port> <path> — via wget inside the service container (busybox or GNU)
  local s="$1" port="$2" p="$3" out
  if [ -z "$(docker compose ps -q "$s" 2>/dev/null)" ]; then bad "$s: not running"; return; fi
  out=$(docker compose exec -T "$s" sh -c "wget -qO- http://127.0.0.1:${port}${p} 2>/dev/null || python -c \"import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:${port}${p}',timeout=4).read().decode())\" 2>/dev/null" 2>/dev/null)
  if [ -n "$out" ]; then say "ok        $s ${p}: $(echo "$out" | head -c 300)"; else bad "$s ${p}: no 2xx response"; fi
}

say "== services =="
[ "$QUIET" = 1 ] || docker compose --profile alt ps --format 'table {{.Service}}\t{{.State}}\t{{.Health}}'
probe kavach-api 8086 /ready
probe kavach-worker 8087 /ready
probe cctns-simulator 8080 /ready
probe analytics 8000 /health
probe platform-api 8080 /api/v1/platform/health
probe platform-web 8080 /
probe kavach-ui 8080 /kavach/
[ -n "$(docker compose --profile alt ps -q kavach-api-alt 2>/dev/null)" ] && probe kavach-api-alt 8086 /ready
st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q kavach-db 2>/dev/null)" 2>/dev/null); [ "$st" = healthy ] && say "ok        kavach-db healthy" || bad "kavach-db: ${st:-absent}"
st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q kafka 2>/dev/null)" 2>/dev/null); [ "$st" = healthy ] && say "ok        kafka healthy" || bad "kafka: ${st:-absent}"
st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q minio 2>/dev/null)" 2>/dev/null); [ "$st" = healthy ] && say "ok        minio healthy" || bad "minio: ${st:-absent}"
[ -n "$(docker compose ps -q martin 2>/dev/null)" ] && say "ok        martin running" || bad "martin: not running"
st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q kavach-proxy 2>/dev/null)" 2>/dev/null); [ "$st" = healthy ] && say "ok        kavach-proxy https://localhost/kavach/ 200" || bad "kavach-proxy: ${st:-absent}"

say "== published ports (AMB-19) =="
if docker compose --profile alt --profile tools config --format json 2>/dev/null | node ../../scripts/check-published-ports.mjs --proxy-conf nginx/kavach.conf >/tmp/kavach-ports.$$ 2>&1 \
   || docker compose --profile alt --profile tools config --format json 2>/dev/null | docker run --rm -i -v "$PWD/../../scripts:/s:ro" -v "$PWD/nginx:/n:ro" node:22-alpine node /s/check-published-ports.mjs --proxy-conf /n/kavach.conf >/tmp/kavach-ports.$$ 2>&1; then
  say "ok        $(tail -1 /tmp/kavach-ports.$$)"
else
  cat /tmp/kavach-ports.$$; fail=1
fi
rm -f /tmp/kavach-ports.$$
if command -v ss >/dev/null; then
  extra=$(ss -Hltnp 2>/dev/null | grep -E 'docker-proxy|dockerd' | awk '{print $4}' | sed -E 's/.*:([0-9]+)$/\1/' | sort -u | grep -vxE '80|443' || true)
  [ -z "$extra" ] && say "ok        ss: Docker listens only on 80/443" || { echo "NOT READY ss: Docker also listens on: $extra"; fail=1; }
fi

say "== data services =="
if [ "$QUIET" = 0 ]; then
  docker compose exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list 2>/dev/null | sed 's/^/kafka topic  /'
  docker compose exec -T kavach-db psql -U postgres -d kavach -XAtc "SELECT 'extension    '||extname||' '||extversion FROM pg_extension ORDER BY 1" 2>/dev/null
  docker compose exec -T kavach-db psql -U postgres -d kavach -XAtc "SELECT 'timescaledb.license = '||current_setting('timescaledb.license')||'; continuous aggregates = '||(SELECT count(*) FROM timescaledb_information.continuous_aggregates)" 2>/dev/null
  docker compose exec -T kavach-db psql -U postgres -d kavach -XAtc "SELECT 'query        '||created_at||' '||outcome FROM kavach.query_log ORDER BY created_at DESC LIMIT 5" 2>/dev/null
  docker compose run --rm -T --entrypoint sh minio-init -c 'mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null && mc ls local' 2>/dev/null | sed 's/^/minio bucket /'
fi
lic=$(docker compose exec -T kavach-db psql -U postgres -d kavach -XAtc "SELECT current_setting('timescaledb.license')" 2>/dev/null)
[ "$lic" = apache ] && say "ok        timescaledb.license = apache (AC-015-3)" || bad "timescaledb.license = '${lic}'"

[ "$fail" = 0 ] && say "== HEALTHY ==" || echo "== NOT HEALTHY =="
exit $fail
