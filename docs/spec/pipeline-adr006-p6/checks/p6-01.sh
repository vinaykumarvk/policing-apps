#!/usr/bin/env bash
# P6-01 Conformance kit (D-P6-1, OD-3): tools/platform-conformance-kit per checks/kit-contract.md, vendored schemas
# identical to the catalogue, the vendor script, the kit's own tests; the oracle-owned controls (a conformant service and
# 23 single-rule violations, _controls.sh all); a real platform service (read-side-api) accepts the kit's tokens.
source "$(dirname "$0")/_lib.sh"
echo "== P6-01 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
for f in package.json package-lock.json VERSION run.mjs schemas/SOURCES.sha256 schemas/database-env.json schemas/platform.event-envelope.v1.json; do need_file "$KIT/$f"; done
[ -n "$(ls "$KIT"/test/*.mjs "$KIT"/test/*.test.* 2>/dev/null | head -1)" ] && grn "kit has tests under test/" || red "no kit tests under $KIT/test/"
jq -e '.private==true and .type=="module" and (.scripts.test|type=="string") and (has("workspaces")|not)' "$KIT/package.json" >/dev/null 2>&1 \
  && grn "kit package.json: private, ESM, test script, no workspaces" || red "$KIT/package.json must be private, type module, with a test script and no workspaces"
bad="$(jq -r '(.dependencies // {}) | keys[] | select(IN("yaml","pg","ajv","ajv-formats")|not)' "$KIT/package.json" 2>/dev/null)"
[ -z "$bad" ] && grn "kit runtime dependencies within yaml, pg, ajv, ajv-formats" || red "kit runtime dependencies outside the contract: $bad"
jq -e '.workspaces | map(test("tools")) | any | not' package.json >/dev/null && grn "kit is not a monorepo workspace" || red "root package.json workspaces include tools/"
grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' "$KIT/VERSION" && grn "VERSION is semver" || red "$KIT/VERSION is not one semver line"
hits="$(git grep -nE --untracked -e "from ['\"](@puda/|@policing-platform/|\.\./\.\./)" -e "require\(" -- "$KIT" ':!**/test/**' ':!**/node_modules/**' 2>/dev/null | head -3)"
[ -z "$hits" ] && grn "kit imports nothing from the monorepo (no workspace or ../../ imports, no require)" || red "kit imports outside itself: $hits"
# vendored schemas = the catalogue's, byte for byte (R-P6-5)
for s in "$CAT"/schemas/platform.event-envelope.v1.json "$CAT"/schemas/topics/*.json; do
  rel="${s#$CAT/}"; cmp -s "$s" "$KIT/$rel" || red "kit $rel differs from the catalogue (or is missing)"
done; grn "kit schemas compared with the catalogue"
node -e '
const fs=require("fs");const c=JSON.parse(fs.readFileSync(process.argv[1]+"/conformance.json"));const d=JSON.parse(fs.readFileSync(process.argv[2]+"/schemas/database-env.json"));
const want={owners:c.database_env_owners,external:c.database_env_external};
process.exit(JSON.stringify(d)===JSON.stringify(want)?0:1)' "$CAT" "$KIT" && grn "schemas/database-env.json equals the catalogue owners/external" || red "$KIT/schemas/database-env.json differs from conformance.json"
node -e '
const fs=require("fs"),cr=require("crypto");const [cat,kit]=process.argv.slice(1);let bad=0,n=0;
for(const l of fs.readFileSync(kit+"/schemas/SOURCES.sha256","utf8").split("\n").filter(Boolean)){const m=/^([0-9a-f]{64})  (.+)$/.exec(l);if(!m){bad++;continue}n++;
 const h=cr.createHash("sha256").update(fs.readFileSync(cat+"/"+m[2])).digest("hex");if(h!==m[1])bad++;}
const need=["conformance.json","schemas/platform.event-envelope.v1.json",...fs.readdirSync(cat+"/schemas/topics").map(f=>"schemas/topics/"+f)];
const listed=fs.readFileSync(kit+"/schemas/SOURCES.sha256","utf8");for(const p of need) if(!listed.includes("  "+p+"\n")&&!listed.endsWith("  "+p)) bad++;
process.exit(bad?1:0)' "$CAT" "$KIT" && grn "schemas/SOURCES.sha256 matches the catalogue files it lists (all schemas + conformance.json)" || red "$KIT/schemas/SOURCES.sha256 stale or incomplete"
kit_install
run "kit unit tests" bash -c "cd \"$KIT\" && npm test"
# vendor script (contract §5)
V1="$TMPD/vend1"; V2="$TMPD/vend2"; mkdir -p "$V1" "$V2"
need_file scripts/vendor-conformance-kit.mjs
run "vendor into a scratch repo" node scripts/vendor-conformance-kit.mjs "$V1"
run "vendor again into another scratch repo" node scripts/vendor-conformance-kit.mjs "$V2"
if [ -d "$V1/.platform-conformance" ]; then
  ( cd "$V1/.platform-conformance" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1 ) && grn "vendored SHA256SUMS verifies" || red "vendored SHA256SUMS does not verify"
  diff -r "$V1/.platform-conformance" "$V2/.platform-conformance" >/dev/null && grn "vendoring is deterministic (byte-identical twice)" || red "two vendor runs differ"
  want="$(cd "$KIT" && find . -type f ! -path './node_modules/*' ! -path './test/*' | sed 's|^\./||' | sort)"
  got="$(cd "$V1/.platform-conformance" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | sort)"
  [ "$want" = "$got" ] && grn "vendored file set = kit minus test/ and node_modules/" || red "vendored file set differs: $(diff <(echo "$want") <(echo "$got") | head -4 | tr '\n' ' ')"
  listed="$(sed 's/^[0-9a-f]*  //' "$V1/.platform-conformance/SHA256SUMS" | sed 's|^\./||')"
  [ "$listed" = "$got" ] && grn "SHA256SUMS lists every vendored file, sorted" || red "SHA256SUMS does not list exactly the vendored files, sorted by path"
  echo tamper >>"$V2/.platform-conformance/run.mjs"; run "re-vendoring repairs a tampered copy" node scripts/vendor-conformance-kit.mjs "$V2"
  diff -r "$V1/.platform-conformance" "$V2/.platform-conformance" >/dev/null && grn "tampered vendored copy restored" || red "re-vendoring left a tampered copy"
else red "vendor script produced no .platform-conformance/"; fi
ls scripts/__tests__/*vendor-conformance-kit* >/dev/null 2>&1 && run "vendor script tests" node --test scripts/__tests__/*vendor-conformance-kit* || red "no scripts/__tests__ test for the vendor script"
# controls (every variant)
if bash "$PIPE/checks/_controls.sh" all >"$TMPD/controls.out" 2>&1; then grn "oracle controls: conformant passes, all 23 violations caught on their own check only ($(grep -c '^  ok   control' "$TMPD/controls.out") runs)"
else red "oracle controls RED"; grep -E '^  RED|^       ' "$TMPD/controls.out" | head -30; fi
# Positive control on a real platform service: read-side-api (authz verifyAccessToken) accepts the kit's tokens and
# rejects every negative token. Only CF-TOKEN: in-repo services do not export OTLP spans yet (exit report item).
docker_ok || finish P6-01
img_build adr006-p6-read-side:oracle Dockerfile.read-side-api . || finish P6-01
pg_up || finish P6-01
psql_c -d postgres -c "CREATE DATABASE read_side" >/dev/null || red "createdb read_side"
mkdir -p "$TMPD/rs-scan"; echo "read-side positive control" >"$TMPD/rs-scan/README"
node "$PIPE/checks/_ctrl_manifest.mjs" --read-side "$TMPD/readside.yaml" "postgres://postgres:oracle@kit:$PG_PORT/read_side" "$PG_BASE/read_side" "$PG_CONTAINER" "$TMPD/rs-scan" adr006-p6-read-side:oracle
kit_eval "read-side-api (real platform verifier) under the kit, CF-TOKEN" "$TMPD/readside.yaml" green CF-TOKEN
run "conformance baseline unchanged" node scripts/check-platform-conformance.mjs --baseline --check
finish P6-01
