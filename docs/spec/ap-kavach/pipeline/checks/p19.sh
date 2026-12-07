#!/usr/bin/env bash
# Exit-criteria for P19 — Demo bundle, rehearsal and security release R3 (FR-007 + FR-015 WP-7..WP-10).
# The INDEPENDENT ORACLE — run by the driver, OUTSIDE the model.
# gate: human (before-start VM/TLS/LUKS2 inputs, before-exit rehearsal sets + presentation reviewers, release sign-offs).
# X4/X5 must run ON THE DEMO VM: set P19_DEMO_HOST (TLS probe target) and P19_ON_DEMO_VM=1. Off the VM they are RED
# by design — this phase cannot be green from a laptop.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null || pwd)"
fail=0
red(){ echo "  RED  $*"; fail=1; }
grn(){ echo "  ok   $*"; }
need_file(){ if [ -s "$1" ] && [ "$(wc -c < "$1")" -ge "${2:-1}" ]; then grn "$1"; else red "missing/too-small: $1"; fi; }
CHECK_ID=p19; . docs/spec/ap-kavach/pipeline/checks/lib/common.sh

echo "== P19 exit-criteria =="

for f in deploy/kavach-demo/docker-compose.yml deploy/kavach-demo/install.sh deploy/kavach-demo/nginx/kavach.conf \
         deploy/kavach-demo/tests/compose-lint.sh deploy/kavach-demo/scripts/check-disk-encryption.sh Dockerfile.kavach-ui \
         apps/kavach-api/migrations/007_rehearsal_fr007.sql apps/kavach-api/eval/sets/rehearsal.v1.json \
         apps/kavach-api/eval/sets/alt-schema.v1.json scripts/check-published-ports.mjs scripts/check-no-timescale.mjs; do need_file "$f"; done
preflight_gate P19

# P19-X1  AMB-19: only 443/80 published
run_ok P19-X1 "published ports" "docker compose -f deploy/kavach-demo/docker-compose.yml config --format json | node scripts/check-published-ports.mjs"
# P19-X2
run_ok P19-X2 "no timescaledb (AM-CLOUDSQL-NOTSDB) + compose-lint" "node scripts/check-no-timescale.mjs && bash deploy/kavach-demo/tests/compose-lint.sh"

# P19-X3  PARTIAL oracle: the rehearsal runs need the VM, the LLM key and an operator. Tightened 2026-12-05 (operator
#   decision on E-5): only reports written by `rehearsal report` count — docs/reviews/kavach-rehearsal-*.md whose
#   header is the generated one, with >= 2 REHEARSAL run sections and >= 1 ALT_SCHEMA run section — plus >= 2 presentation
#   CSVs. ">= 50 scored per run, 2 runs within 48 h, 10/10 alt-schema, reviewer scores" is still judged at the gate.
rep=$(grep -lsE '^# KAVACH rehearsal dry-run report' docs/reviews/kavach-rehearsal-*.md 2>/dev/null)
nr=0; na=0
if [ -n "$rep" ]; then
  nr=$(cat $rep | grep -cE '^### Run [^ ]+ — REHEARSAL ' | tr -d ' ')
  na=$(cat $rep | grep -cE '^### Run [^ ]+ — ALT_SCHEMA ' | tr -d ' ')
fi
nc=$(ls -1 docs/reviews/kavach-rehearsal-*-presentation.csv 2>/dev/null | wc -l | tr -d ' ')
[ "${nr:-0}" -ge 2 ] && grn "P19-X3 REHEARSAL run sections in generated reports ($nr)" || red "P19-X3 fewer than 2 REHEARSAL runs in docs/reviews/kavach-rehearsal-*.md (${nr:-0})"
[ "${na:-0}" -ge 1 ] && grn "P19-X3 ALT_SCHEMA run section in a generated report ($na)" || red "P19-X3 no ALT_SCHEMA run in docs/reviews/kavach-rehearsal-*.md"
[ "${nc:-0}" -ge 2 ] && grn "P19-X3 presentation CSVs ($nc)" || red "P19-X3 fewer than 2 docs/reviews/kavach-rehearsal-*-presentation.csv (${nc:-0})"

# P19-X4  TLS 1.3 only (on the VM)
if [ -n "${P19_DEMO_HOST:-}" ] && command -v testssl.sh >/dev/null; then
  run_ok P19-X4 "testssl.sh --protocols $P19_DEMO_HOST:443" "testssl.sh --quiet --protocols $P19_DEMO_HOST:443"
  log="$CHECK_LOG_DIR/P19-X4.log"
  grep -E 'TLS 1\.3' "$log" | grep -qi 'offered' && ! grep -E 'TLS 1\.3' "$log" | grep -qi 'not offered' \
    && grn "P19-X4 TLS 1.3 offered" || red "P19-X4 TLS 1.3 not offered"
  if grep -E 'TLS 1(\.[012])? |SSLv[23]' "$log" | grep -vi 'not offered' | grep -qi 'offered'; then red "P19-X4 TLS <= 1.2 / SSL offered"
  else grn "P19-X4 TLS 1.2 and lower not offered"; fi
else red "P19-X4 needs P19_DEMO_HOST and testssl.sh (run on/against the demo VM)"; fi

# P19-X5  LUKS2 aes-xts-plain64 512-bit (on the VM; sudo -n so the driver never blocks on a password prompt).
#   Fixed 2026-12-07 (kits README inconsistency 3): sudo runs a ROOT-OWNED installed copy by absolute path
#   (P19_DISK_CHECK, default /usr/local/sbin/kavach-check-disk-encryption), so the sudoers rule names one file the
#   operator cannot edit — not `bash <relative path>`, which was effectively a root grant. The copy must be identical
#   to the reviewed repo script:
#     sudo install -o root -g root -m 0755 deploy/kavach-demo/scripts/check-disk-encryption.sh /usr/local/sbin/kavach-check-disk-encryption
#     sudoers: <operator> ALL=(root) NOPASSWD: /usr/local/sbin/kavach-check-disk-encryption
DISK_CHECK="${P19_DISK_CHECK:-/usr/local/sbin/kavach-check-disk-encryption}"
if [ "${P19_ON_DEMO_VM:-0}" = 1 ]; then
  if [ ! -f "$DISK_CHECK" ]; then red "P19-X5 $DISK_CHECK not installed (see the install line in checks/p19.sh or kit 5)"
  elif ! cmp -s "$DISK_CHECK" deploy/kavach-demo/scripts/check-disk-encryption.sh; then red "P19-X5 $DISK_CHECK differs from deploy/kavach-demo/scripts/check-disk-encryption.sh (re-install it)"
  elif [ "$(stat -c '%U' "$DISK_CHECK" 2>/dev/null || stat -f '%Su' "$DISK_CHECK")" != root ] || [ -w "$DISK_CHECK" ] && [ "$(id -u)" != 0 ]; then red "P19-X5 $DISK_CHECK must be root-owned and not writable by $(id -un)"
  else run_ok P19-X5 "disk encryption (LUKS2, aes-xts-plain64, 512-bit)" "sudo -n \"$DISK_CHECK\""; fi
else red "P19-X5 must run on the demo VM (P19_ON_DEMO_VM=1, passwordless sudo for $DISK_CHECK only)"; fi

# P19-AM-P12-TRUSTPROXY  trustProxy configured in all four APIs (behaviour is tested by the phase's own tests)
for app in dopams-api forensic-api social-media-api kavach-api; do
  grep -rqE 'trustProxy' "apps/$app/src" && grn "P19-AM-P12-TRUSTPROXY trustProxy configured in apps/$app" || red "P19-AM-P12-TRUSTPROXY trustProxy not configured in apps/$app"
done

# P19-X6  all global gates (TG-*) + every phase's exit commands re-run
run_ok P19-X6 "TG-CONTRACTS/ENV-CLOSURE" "python3 docs/spec/ap-kavach/contracts/validate.py"
run_ok P19-X6 "TG-DATA-MODEL" "bash docs/spec/ap-kavach/data-model/verify.sh"
run_ok P19-X6 "TG-ERROR-CLOSURE" "node scripts/check-error-codes.mjs apps/kavach-api apps/cctns-simulator packages/ai-signoff services/analytics"
run_ok P19-X6 "TG-LICENCE (npm + pip)" \
  "npm run check:licences && (cd services/analytics && pip-licenses --from=mixed --partial-match --allow-only=\"MIT;BSD;Apache;PostgreSQL;ISC;Python Software Foundation;Mozilla Public License 2.0;GNU Lesser General Public License\")"
run_ok P19-X6 "full regression (3 APIs + kavach-api + a11y)" \
  "npm run test:dopams && npm run test:forensic && npm run test:social-media && npm --workspace apps/kavach-api run test && npm run test:e2e:a11y"
# E-10 (2026-12-05): the domain suites are not re-runnable on a used database, so every phase re-run gets a FRESH
# throwaway test environment (test-env.sh down + up) in a subshell (run_ok); the caller's own environment is torn down by the loop.
TE=docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh
for p in p01 p02 p03 p04 p05 p06 p07 p08 p09 p10 p11 p12 p13 p14 p15 p16 p17 p18; do
  run_ok P19-X6-$p "re-run checks/$p.sh (fresh test-env)" \
    "bash $TE down >/dev/null 2>&1; eval \"\$(bash $TE up 2>/dev/null)\" && CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/$p.sh"
done
bash $TE down >/dev/null 2>&1   # nothing after this point needs the databases
# The re-run p13/p14/p17 build and remove their own evaluation environment (checks/lib/eval-env.sh up/down around their
# eval / recorded-run / perf criteria; GEMINI_API_KEY from the driver's environment); make sure none is left behind.
bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh down >/dev/null 2>&1

human_note "before start (operator): AMB-10 VMs, TLS certificate, LUKS2 data disk"
human_note "before exit (operator): REHEARSAL set + alt-schema fixture, presentation reviewers, LLM key on the bundle"
human_note "release: Telugu native review signed; PPB-001 decision recorded (synthetic data only to a cloud LLM); uninstall.sh is operator-only"

echo "== $([ $fail -eq 0 ] && echo 'GREEN — P19 exit-criteria met' || echo 'RED — P19 not complete') =="
exit $fail
