#!/usr/bin/env bash
# P0-05 Freeze guardrail. Independent oracle (run by the driver), including oracle-owned negative probes
# on a scratch copy of the tree, so the checker is proven to fail without trusting the agent's own fixtures.
source "$(dirname "$0")/_lib.sh"
echo "== P0-05 exit-criteria =="
oracle_guard
need_file scripts/check-platform-catalogue.mjs 1500
need_file scripts/__tests__/check-platform-catalogue.test.mjs 800
need_file "$CAT/http-allowlist.json" 100
need_file "$CAT/catalogue.lock.json" 100
assert p0-05
run "npm run check:platform-catalogue (repo)" npm run -s check:platform-catalogue
run "node --test check-platform-catalogue" node --test scripts/__tests__/check-platform-catalogue.test.mjs
run "check:repo-layout still green" npm run -s check:repo-layout
node -e 'require("yaml").parse(require("fs").readFileSync(".github/workflows/ci.yml","utf8"))' 2>/dev/null && grn "ci.yml parses" || red "ci.yml does not parse"
for s in "check:platform-catalogue" "scripts/__tests__/adr006-inventory.test.mjs" "scripts/__tests__/check-platform-conformance.test.mjs" "scripts/__tests__/check-platform-catalogue.test.mjs"; do
  grep -q "$s" .github/workflows/ci.yml && grn "ci.yml runs $s" || red "ci.yml missing $s"
done
git diff "$BASE" -- .github/workflows/ci.yml | grep -q '^-[^-]' && red "ci.yml has removed lines (only additions allowed)" || grn "ci.yml change is additive"

# Oracle-owned negative probes on a scratch copy.
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
rsync -a --exclude node_modules --exclude dist --exclude .git apps packages domains package.json "$T/" 2>/dev/null
probe(){ # $1 label, $2 expect (pass|fail)
  if node scripts/check-platform-catalogue.mjs --root "$T" >/dev/null 2>&1; then r=pass; else r=fail; fi
  [ "$r" = "$2" ] && grn "probe: $1 -> $r" || red "probe: $1 -> $r (expected $2)"
}
probe "unmodified copy" pass
mkdir -p "$T/apps/zz-probe-api/src" && echo 'export {};' > "$T/apps/zz-probe-api/src/index.ts"
probe "unregistered backend apps/zz-probe-api" fail; rm -rf "$T/apps/zz-probe-api"
echo 'export const ZZ_PROBE_TOPIC = "zz.probe.v1";' > "$T/packages/api-integrations/src/zz-probe.ts"
probe "unknown topic constant" fail; rm -f "$T/packages/api-integrations/src/zz-probe.ts"
echo 'export const u = process.env.ZZ_PROBE_API_URL;' > "$T/apps/dopams-api/src/zz-probe.ts"
probe "unlisted service URL env" fail; rm -f "$T/apps/dopams-api/src/zz-probe.ts"
if [ -f "$T/$CAT/services.json" ]; then
  cp "$T/$CAT/services.json" "$T/services.bak"; printf '\n' >> "$T/$CAT/services.json"
  probe "catalogue changed without lock bump" fail; mv "$T/services.bak" "$T/$CAT/services.json"
else red "probe: catalogue changed without lock bump -> services.json absent"; fi
probe "restored copy" pass
[ -z "$(git diff --name-only "$BASE" -- apps domains)" ] && grn "no edits to apps/ or domains/ since base (G-P0-001)" || red "apps/ or domains/ modified since base (G-P0-001)"
finish P0-05
