#!/usr/bin/env bash
# Shared helpers for the ADR-006 Phase 6 oracles. Sourced by p6-*.sh and the agent helpers; run by the DRIVER, outside
# the model. The kit contract the oracles test is checks/kit-contract.md.
set -uo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT" || exit 2
PIPE=docs/spec/pipeline-adr006-p6
P6=docs/spec/adr006-p6
CAT=packages/api-integrations/src/platform-catalogue
KIT=tools/platform-conformance-kit
IQW_REPO="${IQW_REPO:-$HOME/compliant-parser}"
KB_REPO="${KB_REPO:-$HOME/Generic-RAG-app}"
IQW_BRANCH=adr006-p6-iqw; KB_BRANCH=adr006-p6-kb
# Docker Desktop on this machine shares $HOME but not the session temp dirs: everything mounted into a container lives here.
WORK="${ADR006_P6_WORK:-$HOME/.cache/adr006-p6}"; mkdir -p "$WORK"
# BASE: tag created before --execute (see README). Scope checks diff against it, so per-phase commits are covered.
BASE="$(git rev-parse -q --verify adr006-p6-base 2>/dev/null || git rev-parse HEAD)"
fail=0
TMPD="$(mktemp -d "$WORK/run.XXXXXX")"; DOCKER_OBJS=(); DOCKER_NET=""; PG_CONTAINER=""
cleanup(){
  local c; for c in "${DOCKER_OBJS[@]:-}"; do [ -n "$c" ] && docker rm -f "$c" >/dev/null 2>&1; done
  [ -n "$PG_CONTAINER" ] && docker rm -f "$PG_CONTAINER" >/dev/null 2>&1
  [ -n "$DOCKER_NET" ] && docker network rm "$DOCKER_NET" >/dev/null 2>&1
  [ -n "$TMPD" ] && pkill -f "$TMPD/" >/dev/null 2>&1   # never leave a control service holding a port
  rm -rf "$TMPD"
}
trap cleanup EXIT
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
run(){ local label="$1"; shift; if "$@" >"$TMPD/out" 2>&1; then grn "$label"; else red "$label"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi; }
finish(){ echo "== $([ $fail -eq 0 ] && echo "GREEN — $1 exit-criteria met" || echo "RED — $1 not complete") =="; exit $fail; }

# ---- monorepo workspaces ----
ws_green(){ local w; for w in "$@"; do
  run "$w typecheck" npm --workspace "$w" run -s typecheck
  # One re-run of a RED full suite (operator amendment carried from P2-P5: load flakes after image builds); printed.
  if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w vitest (full suite)"
  else
    local first; first="$(grep -E '^ *(FAIL|×) ' "$TMPD/out" | head -4 | tr -s ' ' | tr '\n' ';')"
    if npm --workspace "$w" run -s test >"$TMPD/out" 2>&1; then grn "$w vitest (full suite) GREEN on retry — FLAKY first run: ${first:-see log}"
    else red "$w vitest (full suite)"; tail -20 "$TMPD/out" | sed 's/^/       /'; fi
  fi
done; return $fail; }
pkg_build(){ local p; for p in packages/shared packages/authz packages/api-core; do run "$p build" npm --workspace "$p" run -s build; done; }
changed(){ { git diff --name-only "$BASE" -- "$@"; git ls-files --others --exclude-standard -- "$@"; } | sort -u; }

# ---- oracle integrity (the phase agent must not edit the checks) ----
oracle_guard(){
  ( cd "$PIPE/checks" && shasum -a 256 -c oracle.sha256 >/dev/null 2>&1 ) && grn "oracle files match oracle.sha256" || red "oracle files changed (checks/ tampered)"
  if git ls-files --error-unmatch "$PIPE/checks/oracle.sha256" >/dev/null 2>&1; then
    git diff --quiet HEAD -- "$PIPE" && grn "pipeline dir clean vs HEAD" || red "uncommitted edits under $PIPE"
    local c bad=""; for c in $(git log --diff-filter=M --format=%H -- "$PIPE/checks/oracle.sha256"); do
      git log -1 --format=%s "$c" | grep -q '^adr006-p6 oracle amendment (operator):' || bad="$bad $c"
      [ -z "$(git show --name-only --format= "$c" | grep -v '^docs/spec/')" ] || bad="$bad $c"
    done
    [ -z "$bad" ] && grn "oracle.sha256 changed only by operator amendments" || red "oracle.sha256 modified outside an operator amendment:$bad"
  fi
}
MIG_PATHS=('apps/*/migrations/*' 'apps/platform-api/src/migrations/*' 'apps/*/src/migrations/*' 'domains/*/migrations/*' 'packages/*/migrations/*')
frozen_guard(){
  local cf mig cbase="$BASE" c files
  for c in $(git log --format=%H "$BASE..HEAD" -- "$CAT"); do
    git log -1 --format=%s "$c" | grep -qE '^adr006-p6 catalogue amendment [0-9]+\.[0-9]+\.[0-9]+ \(operator\):' || { cbase="$BASE"; break; }
    files="$(git show --name-only --format= "$c" | grep -vE "^$CAT/|^docs/spec/adr006-p0/conformance-baseline.json$|^packages/api-integrations/src/__tests__/")"
    [ -z "$files" ] || { cbase="$BASE"; break; }
    [ "$cbase" = "$BASE" ] && cbase="$c"
  done
  cf="$({ git diff --name-only "$cbase" -- "$CAT"; git ls-files --others --exclude-standard -- "$CAT"; } | sort -u)"
  [ -z "$cf" ] && grn "platform catalogues untouched since ${cbase:0:7} (G-P6-001)" || red "platform catalogue files changed (G-P6-001): $cf"
  run "catalogue check" node scripts/check-platform-catalogue.mjs
  mig="$(git diff --name-status "$BASE" -- "${MIG_PATHS[@]}" | grep -vE '^A[[:space:]]' | head -5)"
  [ -z "$mig" ] && grn "no existing monorepo migration edited, renamed or deleted (G-P6-002)" || red "existing migration files changed (G-P6-002): $mig"
}
secret_guard(){
  local hits; hits="$(git diff "$BASE" -- . ':!**/__tests__/**' ':!**/*.test.*' ':!**/test/**' ':!**/fixtures/**' ':!docs/**' | grep -E '^\+' | grep -E '"d"\s*:\s*"[A-Za-z0-9_-]{30,}"|BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY' | head -3)"
  [ -z "$hits" ] && grn "no private key literals added in the monorepo (G-P6-005)" || red "private key literal added: $hits"
  hits="$(git diff "$BASE" -- deploy e2e | grep -E '^\+' | grep -iE '(ONE_URL_PASSWORD|ONE_URL_OTP|PLATFORM_OTP_CODE)[=:][[:space:]]*["'"'"']?[A-Za-z0-9!@#%^&*]{4,}' | grep -v '\${' | head -3)"
  [ -z "$hits" ] && grn "no one-URL password/OTP literal committed (G-P6-005)" || red "one-URL credential literal committed: $hits"
}

# ---- external repositories (G-P6-007) ----
# ext_guard <repo dir> <work branch> <label>: on the work branch, base tag present, main untouched, work committed,
# nothing pushed from the work branch, pre-push guard installed, migrations add-only (checked per repo by the caller).
ext_base(){ git -C "$1" rev-parse -q --verify adr006-p6-base 2>/dev/null; }
ext_guard(){
  local r="$1" br="$2" l="$3" b
  [ -d "$r/.git" ] || { red "$l repo not found at $r (set IQW_REPO / KB_REPO)"; return 1; }
  b="$(git -C "$r" branch --show-current)"
  [ "$b" = "$br" ] && grn "$l on work branch $br" || red "$l is on '$b', not $br (G-P6-007)"
  [ -n "$(ext_base "$r")" ] && grn "$l base tag adr006-p6-base present" || red "$l has no adr006-p6-base tag"
  [ -z "$(git -C "$r" log --oneline origin/main..main 2>/dev/null)" ] && grn "$l main has no local commits (G-P6-007)" || red "$l main carries local commits (G-P6-007)"
  [ -z "$(git -C "$r" status --porcelain --untracked-files=normal)" ] && grn "$l work committed (clean tree)" || red "$l has uncommitted changes: $(git -C "$r" status --porcelain | head -3 | tr '\n' ' ')"
  git -C "$r" rev-parse -q --verify "refs/remotes/origin/$br" >/dev/null && red "$l: origin/$br exists — the work branch was pushed (G-P6-003)" || grn "$l work branch not pushed"
  [ -x "$r/.git/hooks/pre-push" ] && grep -q 'adr006-p6' "$r/.git/hooks/pre-push" && grn "$l pre-push guard installed" || red "$l pre-push guard missing (.git/hooks/pre-push)"
}
ext_changed(){ local r="$1"; shift; { git -C "$r" diff --name-only "$(ext_base "$r")" -- "$@"; git -C "$r" ls-files --others --exclude-standard -- "$@"; } | sort -u; }
# ext_grep <repo> <regex> <pathspec...>: non-test source of the external repo (working tree incl. untracked).
EXT_NOTEST=(':!**/tests/**' ':!**/test_*.py' ':!**/__tests__/**' ':!**/*.test.*' ':!**/*.spec.*' ':!**/node_modules/**' ':!**/dist/**' ':!.platform-conformance/**' ':!docs/**' ':!**/*.md')
ext_grep(){ local r="$1" re="$2"; shift 2; git -C "$r" grep -nE --untracked -e "$re" -- "$@" "${EXT_NOTEST[@]}" 2>/dev/null; }
ext_has(){ local r="$1" label="$2" re="$3"; shift 3; [ -n "$(ext_grep "$r" "$re" "$@" | head -1)" ] && grn "$label" || red "$label (no /$re/)"; }
ext_lacks(){ local r="$1" label="$2" re="$3" hits; shift 3; hits="$(ext_grep "$r" "$re" "$@" | head -3)"; [ -z "$hits" ] && grn "$label" || red "$label: $hits"; }
ext_test_has(){ local r="$1" label="$2" re="$3" hits; shift 3; hits="$(git -C "$r" grep -lE --untracked -e "$re" -- "$@" 2>/dev/null | grep -E '(^|/)(tests?/|__tests__/|test_[^/]*\.py$|[^/]*\.test\.)' | head -1)"; [ -n "$hits" ] && grn "$label ($hits)" || red "$label (no test matches /$re/)"; }
# Deleted test files must be named in a commit message of the work branch (G-P6-004).
ext_deleted_tests_named(){ local r="$1" l="$2" f miss=""; local msgs; msgs="$(git -C "$r" log --format=%B "$(ext_base "$r")..HEAD")"
  for f in $(git -C "$r" diff --name-only --diff-filter=D "$(ext_base "$r")" -- 'tests/**' '**/tests/**' '**/__tests__/**' '**/*.test.*' 'apps/worker/tests/**'); do
    grep -qF "$f" <<<"$msgs" || miss="$miss $f"; done
  [ -z "$miss" ] && grn "$l: every deleted test file is named in a commit message (G-P6-004)" || red "$l: deleted tests not named in any commit message:$miss"; }
# A secret literal added in an external repo (outside tests).
ext_secret_guard(){ local r="$1" l="$2" hits
  hits="$(git -C "$r" diff "$(ext_base "$r")" -- . ':!**/tests/**' ':!**/__tests__/**' ':!**/*.test.*' ':!.platform-conformance/**' | grep -E '^\+' | grep -E '"d"\s*:\s*"[A-Za-z0-9_-]{30,}"|BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY|(PASSWORD|SECRET)[A-Z_]*\s*[:=]\s*["'"'"'][^"'"'"'$ {]{6,}["'"'"']' | head -3)"
  [ -z "$hits" ] && grn "$l: no key/secret/password literal added (G-P6-005)" || red "$l: secret literal added: $hits"; }

# ---- docker ----
docker_ok(){ docker info >/dev/null 2>&1 && grn "docker available" || { red "docker not running"; return 1; }; }
net_up(){ DOCKER_NET="adr006-p6-net-$$"; docker network create "$DOCKER_NET" >/dev/null || { red "docker network create"; return 1; }; }
# img_build <tag> <dockerfile> <context> [build args...]
img_build(){ local tag="$1" df="$2" ctx="$3"; shift 3
  if DOCKER_BUILDKIT=1 docker build -q -f "$df" -t "$tag" "$@" "$ctx" >"$TMPD/build.${tag//[:\/]/_}.log" 2>&1; then grn "image builds: $df"; else red "image build failed: $df"; tail -25 "$TMPD/build.${tag//[:\/]/_}.log" | sed 's/^/       /'; return 1; fi; }
ctr_run(){ local n="$1"; shift; DOCKER_OBJS+=("$n"); docker run -d --name "$n" "$@" >"$TMPD/run.$n.log" 2>&1 || { red "docker run $n: $(tail -2 "$TMPD/run.$n.log")"; return 1; }; }
host_port(){ docker port "$1" "${2:-8080}/tcp" | head -1 | sed 's/.*://'; }
wait_http(){ local url="$1" i; for i in $(seq 1 "${2:-60}"); do curl -sk -o /dev/null "$url" && return 0; sleep 1; done; return 1; }
free_port(){ node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
PG_IMAGE="${ADR006_PG_IMAGE:-postgres:16-alpine}"
# pg_up [image]: throwaway Postgres on a FIXED host port (stop/start keeps it) -> PG_CONTAINER PG_PORT PG_BASE
pg_up(){
  local img="${1:-$PG_IMAGE}"; PG_CONTAINER="adr006-p6-pg-$$"; PG_PORT="$(free_port)"
  docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=oracle -e POSTGRES_USER=postgres -p "127.0.0.1:$PG_PORT:5432" "$img" >/dev/null 2>"$TMPD/pg.err" \
    || { red "docker run $img failed: $(head -2 "$TMPD/pg.err")"; return 1; }
  local i; for i in $(seq 1 60); do docker exec "$PG_CONTAINER" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  sleep 1; PG_BASE="postgres://postgres:oracle@127.0.0.1:$PG_PORT"; grn "throwaway postgres up ($img)"
}
psql_c(){ docker exec -i "$PG_CONTAINER" psql -U postgres -h 127.0.0.1 -v ON_ERROR_STOP=1 -qtA "$@"; }
PUBSUB_IMAGE=gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators
pubsub_up(){ [ -n "${PUBSUB_EMULATOR_HOST:-}" ] && return 0
  local n="adr006-p6-pubsub-$$" port; port="$(free_port)"
  ctr_run "$n" -p "127.0.0.1:$port:8085" "$PUBSUB_IMAGE" gcloud beta emulators pubsub start --host-port=0.0.0.0:8085 --project=adr006-p6-oracle || return 1
  wait_http "http://127.0.0.1:$port/" 90 || { red "pubsub emulator did not answer"; return 1; }
  export PUBSUB_EMULATOR_HOST="127.0.0.1:$port" PUBSUB_PROJECT_ID=adr006-p6-oracle; grn "pubsub emulator up"
}

# ---- conformance kit ----
KIT_ALL="CF-TOKEN,CF-NO-LOCAL-LOGIN,CF-SCOPE,CF-TRACE,CF-AUDIT,CF-EVENT-ENVELOPE,CF-NO-CROSS-DB,CF-HEALTH"
kit_install(){ [ -f "$KIT/package-lock.json" ] || { red "$KIT/package-lock.json missing"; return 1; }
  run "kit dependencies install from its own lockfile" bash -c "cd \"$KIT\" && npm ci --no-audit --no-fund --loglevel=error"; }
# kit_eval <label> <manifest> <expect: green | violation:CF-X> [--only list] -> runs the kit, judged by _kitcheck.mjs
kit_eval(){ local label="$1" man="$2" exp="$3" only="${4:-$KIT_ALL}" rc
  ( cd "$ROOT" && node "$KIT/run.mjs" --manifest "$man" --only "$only" ) >"$TMPD/kit.out" 2>"$TMPD/kit.err"; rc=$?
  if node "$PIPE/checks/_kitcheck.mjs" --expect "$exp" --only "$only" --exit "$rc" --label "$label" <"$TMPD/kit.out"; then :; else fail=1
    tail -5 "$TMPD/kit.err" | sed 's/^/       stderr: /'; fi; }
# The oracle-owned controls (P6-01) re-run by every later kit-using phase, so a kit edit can never pass unnoticed.
kit_controls(){ bash "$PIPE/checks/_controls.sh" "${1:-all}" >"$TMPD/controls.out" 2>&1 && grn "kit still passes the oracle controls ($(grep -c '^  ok' "$TMPD/controls.out") checks)" \
  || { red "kit fails the oracle controls"; grep -E 'RED' "$TMPD/controls.out" | head -8 | sed 's/^/       /'; }; }

# ---- external test runners (also agent-callable through iqwtest.sh / kbtest.sh) ----
pip_cache(){ docker volume create adr006-p6-pipcache >/dev/null 2>&1; }

# snapshot <repo> <dir>: tracked + untracked (not ignored) files of the working tree, without .git
snapshot(){ rm -rf "$2"; mkdir -p "$2"; ( cd "$1" && git ls-files -co --exclude-standard -z \
  | python3 -c 'import sys,os; sys.stdout.write("".join(p+"\0" for p in sys.stdin.read().split("\0") if p and os.path.lexists(p)))' \
  | tar --null -T - -cf - ) | tar -xf - -C "$2"; }
iqw_pytest(){ pip_cache; local s="$WORK/iqw-snap-$$"; snapshot "$IQW_REPO" "$s"
  docker run --rm -v "$s:/src:ro" -v adr006-p6-pipcache:/root/.cache/pip python:3.12-slim bash -c '
    set -o pipefail; cp -r /src /w && cd /w || exit 1
    pip install -q --root-user-action=ignore -r requirements.txt pytest pytest-asyncio httpx $( [ -f requirements-dev.txt ] && echo "-r requirements-dev.txt" ) 2>&1 | grep -v notice | tail -3
    python -m pytest -q -p no:cacheprovider tests "$@" 2>&1 | tail -15; a=${PIPESTATUS[0]}
    cd services/knowledge-intelligence-service && pip install -q --root-user-action=ignore -e . pytest pytest-asyncio httpx 2>&1 | grep -v notice | tail -3
    python -m pytest -q -p no:cacheprovider 2>&1 | tail -6; b=${PIPESTATUS[0]}
    echo "IQW_PYTEST tests=$a kis=$b"; [ $a -eq 0 ] && [ $b -eq 0 ]' bash "$@" >"$TMPD/iqwpy.out" 2>&1; local rc=$?
  rm -rf "$s"; [ "${VERBOSE:-0}" = 1 ] && cat "$TMPD/iqwpy.out"
  if [ $rc -eq 0 ]; then grn "IQW pytest green ($(grep -oE '[0-9]+ passed' "$TMPD/iqwpy.out" | tr '\n' '+' | sed 's/+$//'))"; else red "IQW pytest RED"; [ "${VERBOSE:-0}" = 1 ] || tail -25 "$TMPD/iqwpy.out" | sed 's/^/       /'; fi; }
kb_deps(){ [ -d "$KB_REPO/node_modules" ] || ( cd "$KB_REPO" && npm ci --no-audit --no-fund --loglevel=error ) >"$TMPD/kbci.out" 2>&1 || { red "npm ci in $KB_REPO"; tail -5 "$TMPD/kbci.out"; return 1; }; }
kb_api(){ kb_deps || return 1
  run "knowledge apps/api vitest" bash -c "cd \"$KB_REPO\" && npm --workspace apps/api run -s test -- $*"
  if [ -n "$(cd "$KB_REPO" && jq -r '.scripts.test // empty' packages/api-core/package.json)" ]; then run "knowledge packages/api-core tests" bash -c "cd \"$KB_REPO\" && npm --workspace packages/api-core run -s test"; fi; }
kb_typecheck(){ kb_deps || return 1; run "knowledge typecheck" bash -c "cd \"$KB_REPO\" && npm run -s typecheck"; }
kb_web(){ kb_deps || return 1; run "knowledge web build" bash -c "cd \"$KB_REPO\" && npm run -s build:packages && npm --workspace apps/web run -s build"; }
kb_worker(){ pip_cache; local s="$WORK/kbw-snap-$$"; snapshot "$KB_REPO" "$s"
  docker run --rm -v "$s/apps/worker:/src:ro" -v adr006-p6-pipcache:/root/.cache/pip python:3.12-slim bash -c '
    set -o pipefail; cp -r /src /w && cd /w || exit 1
    pip install -q --root-user-action=ignore -r requirements.txt pytest pytest-asyncio $( [ -f requirements-dev.txt ] && echo "-r requirements-dev.txt" ) 2>&1 | grep -v notice | tail -3
    python -m pytest -q -p no:cacheprovider tests "$@" 2>&1 | tail -12' bash "$@" >"$TMPD/kbw.out" 2>&1; local rc=$?
  rm -rf "$s"; [ "${VERBOSE:-0}" = 1 ] && cat "$TMPD/kbw.out"
  if [ $rc -eq 0 ]; then grn "knowledge worker pytest green ($(grep -oE '[0-9]+ passed' "$TMPD/kbw.out" | tail -1))"; else red "knowledge worker pytest RED"; [ "${VERBOSE:-0}" = 1 ] || tail -20 "$TMPD/kbw.out" | sed 's/^/       /'; fi; }
build_iqw(){ img_build adr006-p6-iqw:oracle "$IQW_REPO/Dockerfile" "$IQW_REPO" && export SERVICE_IMAGE=adr006-p6-iqw:oracle; }
build_kb(){ img_build adr006-p6-kb-api:oracle "$KB_REPO/Dockerfile.api" "$KB_REPO" && export SERVICE_IMAGE=adr006-p6-kb-api:oracle; }
# manifest_check <iqw|knowledge> <manifest>: the manifest describes the real image and a meaningful scope matrix.
manifest_check(){ python3 "$PIPE/checks/_manifest_check.py" "$1" "$2" && grn "$1 manifest invariants hold" || red "$1 manifest invariants (see above)"; }
