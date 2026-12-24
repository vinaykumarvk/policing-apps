#!/usr/bin/env bash
# Runs the suite against a throwaway Postgres: bash apps/raise112-api/scripts/testdb.sh [vitest filter...]
set -euo pipefail
cd "$(dirname "$0")/.."
name="raise112-test-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1' EXIT
docker run -d --name "$name" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=raise112 -p 127.0.0.1::5432 postgres:15-alpine >/dev/null
port="$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')"
export RAISE112_DATABASE_URL="postgres://postgres:test@127.0.0.1:$port/raise112" DATABASE_SSL=false
npm run -s migrate
npx vitest run "$@"
