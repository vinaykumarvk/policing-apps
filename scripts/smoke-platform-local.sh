#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"

COMPOSE_FILE="deploy/docker-compose/policing-platform.yml"
NGINX_FILE="deploy/nginx/policing-platform.local.conf"
BASE_URL="${PLATFORM_PILOT_BASE_URL:-http://127.0.0.1:${POLICING_PLATFORM_PORT:-8088}}"

ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'RED  %s\n' "$*" >&2; exit 1; }

need_file() {
  local file="$1"
  local min_bytes="${2:-1}"
  [ -s "$file" ] || fail "missing file: $file"
  [ "$(wc -c < "$file")" -ge "$min_bytes" ] || fail "file too small: $file"
  ok "$file"
}

contains() {
  local pattern="$1"
  local file="$2"
  grep -Eiq "$pattern" "$file" || fail "$file missing pattern: $pattern"
  ok "$file contains $pattern"
}

http_code() {
  local path="$1"
  curl -k -sS -o /tmp/platform-smoke-body.json -w "%{http_code}" "${BASE_URL}${path}" || true
}

expect_code() {
  local path="$1"
  local expected="$2"
  local code
  code="$(http_code "$path")"
  [ "$code" = "$expected" ] || fail "GET $path returned $code, expected $expected"
  ok "GET $path -> $code"
}

need_file "$COMPOSE_FILE" 500
need_file "$NGINX_FILE" 300
need_file "e2e/tests/platform-pilot-flow.spec.ts" 300

ruby -ryaml -e "YAML.load_file('$COMPOSE_FILE')" >/dev/null 2>&1 \
  && ok "compose yaml parses" \
  || fail "compose yaml invalid"

contains "platform-web" "$COMPOSE_FILE"
contains "platform-api" "$COMPOSE_FILE"
contains "dopams-api" "$COMPOSE_FILE"
contains "forensic-api" "$COMPOSE_FILE"
contains "social-media-api" "$COMPOSE_FILE"
contains "knowledge-api" "$COMPOSE_FILE"
contains "iqw-api" "$COMPOSE_FILE"
contains "pgvector" "$COMPOSE_FILE"
contains "redis-queue" "$COMPOSE_FILE"
contains "object-storage" "$COMPOSE_FILE"
contains "/domains/dopams" "$NGINX_FILE"
contains "/domains/forensic" "$NGINX_FILE"
contains "/domains/social-media" "$NGINX_FILE"
contains "/domains/knowledge" "$NGINX_FILE"
contains "/domains/iqw" "$NGINX_FILE"
contains "PLATFORM_ROUTE_BLOCKED" "$NGINX_FILE"
for mount in /dopams/ /forensic/ /social/ /kavach/ /api/dopams/ /api/forensic/ /api/social-media/ /api/kavach/; do
  contains "location[^{]*${mount}" "$NGINX_FILE"
done
if grep -Eq 'set \$[a-z_]*pilot_claim|X-Platform-Smoke-Persona' "$NGINX_FILE"; then
  fail "$NGINX_FILE still synthesises pilot claims"
fi
ok "$NGINX_FILE synthesises no claims"
contains "Knowledge routes are exposed|knowledge.*routes" "$NGINX_FILE"

contains "proxy_pass[[:space:]]+http://knowledge_api" "$NGINX_FILE"

if ! grep -Eiq "^[[:space:]]{2}knowledge-api:[[:space:]]*$" "$COMPOSE_FILE"; then
  fail "Knowledge service is not active in compose profile"
fi
ok "Knowledge service is active in compose profile"

if curl -k -fsS --max-time 2 "${BASE_URL}/health" >/tmp/platform-smoke-health.json 2>/dev/null; then
  ok "live proxy reachable at $BASE_URL"
  expect_code "/api/v1/platform/health" "200"
  # ADR-006 P2-02: the local edge no longer injects synthetic claims, so the claim-driven registry checks (default
  # pilot claim and the X-Platform-Smoke-Persona personas) are retired; identity comes only from the platform session
  # (platform-api already drops client claim headers). Probe the one-URL edge rules instead.
  expect_code "/dopams" "301"
  expect_code "/api/dopams/v1/health" "401"
  grep -q '"TOKEN_MISSING"' /tmp/platform-smoke-body.json || fail "/api/dopams/ without token is not TOKEN_MISSING"
  ok "edge answers TOKEN_MISSING for /api/dopams/ without a token"
  expect_code "/api/no-such-domain/v1/x" "404"
  grep -q '"NOT_FOUND"' /tmp/platform-smoke-body.json || fail "unknown /api/<x>/ is not NOT_FOUND JSON"
  ok "edge answers NOT_FOUND JSON for unknown API prefixes"
  expect_code "/domains/dopams/health" "200"
  expect_code "/domains/iqw/health" "200"
  expect_code "/domains/forensic/health" "200"
  expect_code "/domains/social-media/health" "200"
  expect_code "/domains/knowledge/health" "200"
else
  ok "live proxy not running; static profile and route-blocking checks completed"
  ok "start with: docker compose -f $COMPOSE_FILE up --wait"
fi
