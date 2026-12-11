#!/usr/bin/env bash
# Commit FIR changes in the running one-URL stack's CCTNS simulator (ADR-006 P4-06, D-P4-6).
#
#   bash deploy/docker-compose/one-url-fir-inject.sh <count>
#
# Runs the simulator's own live injector (apps/cctns-simulator/scripts/inject.ts) inside the cctns-simulator container
# with the container's database login (no credential passes through this script): <count> committed changes, each a
# new FIR (one distinct fir_id per line; no updates, no rolled-back ticks). Prints exactly one line
# `COMMITTED <fir_id> <record_version>` per change on stdout; everything else goes to stderr. The case-fir poller picks
# the changes up from the simulator's change feed and publishes cctns.fir.v1; the kavach worker applies them.
# Bring the stack up first with one-url-up.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
PROJECT="policing-one-url"
die() { echo "one-url-fir-inject: ERROR: $*" >&2; exit 1; }

count="${1:-}"
[[ "$count" =~ ^[0-9]+$ ]] && [ "$count" -ge 1 ] && [ "$count" -le 1000 ] || die "usage: one-url-fir-inject.sh <count 1..1000>"
command -v docker >/dev/null || die "docker not found"

dc() { docker compose -p "$PROJECT" -f deploy/docker-compose/one-url.yml "$@"; }
[ -n "$(dc ps -q cctns-simulator 2>/dev/null)" ] || die "the cctns-simulator service is not running (start the stack with one-url-up.sh)"

# a fresh seed per call, so repeated calls pick different stations and crime heads
seed="$(node -e 'console.log(require("crypto").randomInt(1, 2147483647))' 2>/dev/null || echo $$)"
out="$(dc exec -T cctns-simulator npx tsx scripts/inject.ts --count "$count" --per-minute 600 \
  --update-ratio 0 --rollback-ratio 0 --seed "$seed")" || { printf '%s\n' "$out" >&2; die "the simulator injector failed"; }

committed="$(printf '%s\n' "$out" | grep -E '^COMMITTED [0-9]+ [0-9]+$' || true)"
printf '%s\n' "$out" | grep -vE '^COMMITTED [0-9]+ [0-9]+$' >&2 || true
n="$(printf '%s' "$committed" | grep -c . || true)"
[ "$n" -eq "$count" ] || die "expected $count committed changes, the injector reported $n"
printf '%s\n' "$committed"
