#!/usr/bin/env bash
# Shared helpers for the AP KAVACH phase checks (sourced by checks/pNN.sh; never run directly).
# Every helper is an assertion the DRIVER runs outside the model. Nothing here writes outside
# docs/spec/ap-kavach/pipeline/logs/ (gitignored), and nothing here edits code, specs or databases.
#
# Conventions
#   - The calling check has already cd'ed to the repo root and defined fail/red/grn/need_file (template).
#   - CHECK_LOG_DIR holds full command output; only a tail is echoed on failure.
#   - ripgrep is not assumed (it is a shell function in interactive zsh, absent in bash): grep -E / perl are used.

PIPE_DIR="docs/spec/ap-kavach/pipeline"
# The analytics virtualenv (built by P15 at the repo root) provides `python` for services/analytics checks.
# APPENDED (not prepended) so its interpreter never shadows system tools that need other Python packages.
if [ -d "$PWD/.venv-analytics/bin" ]; then case ":$PATH:" in *":$PWD/.venv-analytics/bin:"*) ;; *) PATH="$PATH:$PWD/.venv-analytics/bin" ;; esac; fi
CHECK_LOG_DIR="${CHECK_LOG_DIR:-$PIPE_DIR/logs/checks/${CHECK_ID:-adhoc}-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$CHECK_LOG_DIR"

# need_dir <dir> — absence checks over a directory that does not exist yet must not pass vacuously.
need_dir(){ if [ -d "$1" ]; then grn "dir $1"; else red "missing dir: $1"; fi; }

# run_ok <criterion-id> <label> <command...> — GREEN iff the command exits 0. Output kept in the log dir.
run_ok(){
  local id="$1" label="$2"; shift 2
  local log="$CHECK_LOG_DIR/${id}.log" n=2
  # a repeated id gets its own log (id-2.log, id-3.log …) instead of overwriting the earlier step's evidence
  while [ -e "$log" ]; do log="$CHECK_LOG_DIR/${id}-${n}.log"; n=$((n+1)); done
  if ( eval "$*" ) >"$log" 2>&1; then grn "$id $label"; else
    red "$id $label (exit non-zero; log: $log)"; tail -n 15 "$log" 2>/dev/null | sed 's/^/         | /'; fi
}

# count_re <ERE> <include-glob|-> <path...> — prints the number of matching lines (rg -n | wc -l equivalent).
count_re(){
  local re="$1" inc="$2"; shift 2
  local paths=() p
  for p in "$@"; do [ -e "$p" ] && paths+=("$p"); done
  [ ${#paths[@]} -eq 0 ] && { echo 0; return; }
  if [ "$inc" = "-" ]; then grep -rnE -- "$re" "${paths[@]}" 2>/dev/null | wc -l | tr -d ' '
  else grep -rnE --include="$inc" -- "$re" "${paths[@]}" 2>/dev/null | wc -l | tr -d ' '; fi
}

# expect_zero <criterion-id> <label> <count> — GREEN iff count == 0.
expect_zero(){ if [ "$3" = 0 ]; then grn "$1 $2 (0)"; else red "$1 $2 ($3 found, expected 0)"; fi; }

# count_field_label_t <dir...> — CLAUDE.md pre-commit pattern  rg -U -n '<Field\b[^>]*?\slabel=\{t\(' -g '*.tsx'
# (multi-line; perl -0777 reproduces rg -U semantics; [^>] spans newlines in both).
count_field_label_t(){
  local d n=0 c
  for d in "$@"; do
    [ -d "$d" ] || continue
    c=$(find "$d" -name '*.tsx' -type f -print0 | xargs -0 perl -0777 -ne 'while(/<Field\b[^>]*?\slabel=\{t\(/g){print "x\n"}' 2>/dev/null | wc -l | tr -d ' ')
    n=$((n + c))
  done
  echo "$n"
}

# mobile_first_static <criterion-id> <ui-src-dir...> — defaults.ui_review_criteria.mobile_first_static (machine part):
#   no px breakpoints in CSS, no 100vh anywhere in the touched UI src. (":hover has :active" stays a reviewer item.)
mobile_first_static(){
  local id="$1"; shift
  local d
  for d in "$@"; do need_dir "$d"; done
  expect_zero "$id" "no px media-query breakpoints in $*" "$(count_re '@media[^{]*[0-9]+px' '*.css' "$@")"
  expect_zero "$id" "no 100vh in $*" "$(count_re '100vh' - "$@")"
}

# citizen_bilingual <criterion-id> — CLAUDE.md pre-commit verification (must stay 0 in every UI phase).
citizen_bilingual(){ expect_zero "$1" "CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src" "$(count_field_label_t apps/citizen/src)"; }

# verify_twice <criterion-id> — TG-DATA-MODEL: data-model/verify.sh, 0 failed on two consecutive runs.
verify_twice(){
  local id="$1" i
  for i in 1 2; do run_ok "$id-run$i" "data-model/verify.sh run $i (0 failed)" "bash docs/spec/ap-kavach/data-model/verify.sh"; done
}

# baseline_regression <criterion-id> — TS-FR001-INT-01 (the three domain API suites).
baseline_regression(){
  run_ok "$1" "baseline regression (test:dopams, test:forensic, test:social-media)" "npm run test:dopams && npm run test:forensic && npm run test:social-media"
  # A suite that found no database skips its DB-backed tests and still exits 0 — that is not evidence.
  local log="$CHECK_LOG_DIR/$1.log"
  if grep -q "DB-backed tests will skip" "$log" 2>/dev/null; then
    red "$1 DB-backed tests skipped (no database): export DATABASE_URL / DOPAMS_DATABASE_URL / FORENSIC_DATABASE_URL / SM_DATABASE_URL for a migrated + seeded test DB"
  elif [ "$(grep -c "DB-backed tests will run" "$log" 2>/dev/null)" -ge 3 ]; then
    grn "$1 DB_READY in all three suites"
  else
    red "$1 could not confirm DB_READY in all three suites"
  fi
}

# need_glob <glob> — at least one file matches (e.g. a dated review record).
need_glob(){ if compgen -G "$1" >/dev/null; then grn "exists: $1"; else red "no file matches: $1"; fi; }

# preflight_gate <phase> — after the cheap artifact checks: if anything is already RED, stop before the expensive
# criteria (docker, suites, e2e). The result is still RED (honest), just fast. CHECK_FULL=1 runs everything anyway.
preflight_gate(){
  if [ "$fail" -ne 0 ] && [ "${CHECK_FULL:-0}" != 1 ]; then
    echo "  ..   expected artifacts missing: remaining exit criteria NOT attempted (CHECK_FULL=1 to force)"
    echo "== RED — $1 not complete =="; exit 1
  fi
}

# human_note <text> — a criterion the driver cannot decide; recorded, never counted as GREEN evidence.
human_note(){ echo "  HUMAN $*"; }

# puda_no_new_failures <id> — PUDA apps/api: no failures beyond docs/reviews/P08-puda-known-failures.txt (P08 escalation;
# PUDA login returns its token only as a cookie). Needs PUDA_TEST_DATABASE_URL (checks/lib/test-env.sh up).
puda_no_new_failures(){
  local id="$1" pj
  if [ -z "${PUDA_TEST_DATABASE_URL:-}" ]; then red "$id PUDA_TEST_DATABASE_URL not set (use checks/lib/test-env.sh up)"; return; fi
  pj="$(cd "$CHECK_LOG_DIR" && pwd)/$id.json"
  ( cd apps/api && env DATABASE_URL="$PUDA_TEST_DATABASE_URL" DATABASE_URL_TEST="$PUDA_TEST_DATABASE_URL" DATABASE_SSL=false NODE_ENV=test VITEST=true \
      JWT_SECRET="puda-check-$$-$RANDOM-$RANDOM" ALLOWED_ORIGINS=http://localhost:5173 RATE_LIMIT_MAX=10000 AADHAR_OTP_DEV_BYPASS=false \
      npx vitest run --reporter=json --outputFile="$pj" ) >"$CHECK_LOG_DIR/$id.log" 2>&1
  if python3 - "$pj" docs/reviews/P08-puda-known-failures.txt <<'PY'
import json,sys,re
norm=lambda t: re.sub(r"\s*[›>]\s*"," > ",t.strip())
d=json.load(open(sys.argv[1]))
known={norm(l) for l in open(sys.argv[2]) if l.strip() and not l.startswith("#")}
failed=set(); passed=0
for f in d["testResults"]:
    fn="apps/api/"+f["name"].split("apps/api/")[-1]
    for a in f["assertionResults"]:
        if a["status"]=="failed": failed.add(norm(fn+" > "+" > ".join(a["ancestorTitles"]+[a["title"]])))
        elif a["status"]=="passed": passed+=1
new=sorted(failed-known)
print(f"  ..   PUDA passed={passed} failed={len(failed)} known={len(known)} new={len(new)}")
for n in new: print("  ..   NEW:",n)
sys.exit(0 if passed>500 and not new else 1)
PY
  then grn "$id PUDA: no new failures versus base"; else red "$id PUDA: new failures or suite did not run (log: $CHECK_LOG_DIR/$id.log)"; fi
}
