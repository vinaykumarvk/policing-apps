#!/usr/bin/env bash
# Shared helpers for the ADR-006 Phase 0 oracles. Sourced by p0-*.sh; run by the DRIVER, outside the model.
set -uo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 2
PIPE=docs/spec/pipeline-adr006-p0
CAT=packages/api-integrations/src/platform-catalogue
P0=docs/spec/adr006-p0
# BASE: tag created before --execute (see README). Scope checks diff against it, so per-phase commits are covered.
BASE="$(git rev-parse -q --verify adr006-p0-base 2>/dev/null || git rev-parse HEAD)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
run(){ local label="$1"; shift; if "$@" >/tmp/adr006p0.$$.out 2>&1; then grn "$label"; else red "$label"; tail -15 /tmp/adr006p0.$$.out | sed 's/^/       /'; fi; rm -f /tmp/adr006p0.$$.out; }
assert(){ node "$PIPE/checks/_assert.mjs" "$1" || fail=1; }

# Oracle integrity: the phase agent must not edit the checks. oracle.sha256 pins every file in checks/,
# and must itself never have been modified in a commit or the working tree.
oracle_guard(){
  ( cd "$PIPE/checks" && shasum -a 256 -c oracle.sha256 >/dev/null 2>&1 ) && grn "oracle files match oracle.sha256" || red "oracle files changed (checks/ tampered)"
  if git ls-files --error-unmatch "$PIPE/checks/oracle.sha256" >/dev/null 2>&1; then
    git diff --quiet HEAD -- "$PIPE/checks" && grn "checks/ clean vs HEAD" || red "uncommitted edits under checks/"
    [ -z "$(git log --diff-filter=M --format=%H -- "$PIPE/checks/oracle.sha256")" ] && grn "oracle.sha256 never modified" || red "oracle.sha256 modified in history"
  fi
}
# Baseline regression: existing api-integrations suite + typecheck stay green.
pkg_green(){
  run "api-integrations typecheck" npm --workspace packages/api-integrations run -s typecheck
  run "api-integrations vitest (full suite)" npm --workspace packages/api-integrations run -s test
}
# A generator printing JSON to stdout must reproduce the committed file, twice (determinism).
reproducible(){ # $1 label, $2 committed file, rest = command
  local label="$1" file="$2"; shift 2
  local a b; a="$(mktemp)"; b="$(mktemp)"
  if "$@" >"$a" 2>/dev/null && "$@" >"$b" 2>/dev/null && cmp -s "$a" "$b" && cmp -s "$a" "$file"; then grn "$label reproducible and equals $file"; else red "$label not reproducible or differs from $file"; fi
  rm -f "$a" "$b"
}
finish(){ echo "== $([ $fail -eq 0 ] && echo "GREEN — $1 exit-criteria met" || echo "RED — $1 not complete") =="; exit $fail; }
