#!/usr/bin/env bash
# P2-06 One-URL journey on the local stack. Independent oracle: brings the stack up itself, probes it, runs the journey, tears it down.
source "$(dirname "$0")/_lib.sh"
echo "== P2-06 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
UP=deploy/docker-compose/one-url-up.sh; DOWN=deploy/docker-compose/one-url-down.sh
SPEC=e2e/tests/one-url/one-url.spec.ts; CFG=e2e/playwright.one-url.config.ts
need_file "$UP" 200; need_file "$DOWN" 50; need_file "$SPEC" 1500; need_file "$CFG" 200
for m in /dopams/ /forensic/ /social/ /kavach/; do grep -qF "$m" "$SPEC" && grn "journey spec visits $m" || red "journey spec does not visit $m"; done
grep -qE "origin|host" "$SPEC" && grn "journey spec asserts the origin/host" || red "journey spec does not assert origin/host"
grep -qi "logout\|sign out\|signout" "$SPEC" && grn "journey spec covers logout" || red "journey spec does not cover logout"
docker_ok || finish P2-06
export ONE_URL_USER="oneurl.officer"
export ONE_URL_PASSWORD="Ou-$(openssl rand -hex 12)"
export ONE_URL_OTP="$(node -e 'console.log(String(require("crypto").randomInt(100000,999999)))')"
teardown(){ bash "$DOWN" >"$TMPD/down.log" 2>&1 || true; }
trap 'teardown; cleanup' EXIT
teardown
TO="$(command -v timeout || command -v gtimeout || true)"
if ${TO:+$TO 2400} bash "$UP" >"$TMPD/up.log" 2>&1 </dev/null; then
  EDGE_URL="$(tail -1 "$TMPD/up.log" | sed -n 's/^EDGE_URL=//p')"
  [ -n "$EDGE_URL" ] && grn "stack up, EDGE_URL=$EDGE_URL" || { red "up script did not print EDGE_URL=<origin> as its last line"; tail -5 "$TMPD/up.log" | sed 's/^/       /'; }
else
  red "one-url-up.sh failed"; tail -30 "$TMPD/up.log" | sed 's/^/       /'; EDGE_URL=""
fi
if [ -n "$EDGE_URL" ]; then
  EDGE_URL="$EDGE_URL" NODE_TLS_REJECT_UNAUTHORIZED=0 node "$PIPE/checks/_journey_probe.mjs" || fail=1
  if (cd e2e && EDGE_URL="$EDGE_URL" npx playwright test -c playwright.one-url.config.ts --reporter=line) >"$TMPD/pw.log" 2>&1; then
    grn "Playwright one-URL journey green"; grep -E "passed" "$TMPD/pw.log" | tail -1 | sed 's/^/       /'
  else red "Playwright one-URL journey failed"; tail -30 "$TMPD/pw.log" | sed 's/^/       /'; fi
fi
teardown
left="$(docker ps -a --format '{{.Names}}' | grep -E 'one-url|oneurl' || true)"
[ -z "$left" ] && grn "down script removed the stack" || red "containers left after one-url-down.sh: $left"
finish P2-06
