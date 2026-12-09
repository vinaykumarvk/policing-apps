#!/usr/bin/env bash
# P1-01 Access-token contract and decision log. Independent oracle (run by the driver, outside the model).
source "$(dirname "$0")/_lib.sh"
echo "== P1-01 exit-criteria =="
oracle_guard
frozen_guard
secret_guard
need_file "$P1/decisions.md" 2500
need_file packages/authz/src/access-token.ts 1500
need_file packages/authz/src/schemas/platform-access-token.v1.json 600
need_file packages/authz/src/__tests__/access-token.test.ts 2000
run "claims schema compiles (Ajv2020 strict)" node -e 'const A=require("ajv/dist/2020").default;const a=new A({strict:true,allErrors:true});require("ajv-formats")(a);a.compile(require("./packages/authz/src/schemas/platform-access-token.v1.json"))'
assert decisions
[ -z "$(git diff --name-only --diff-filter=D "$BASE" -- packages/authz)" ] && grn "no authz file deleted" || red "authz files deleted in P1-01"
run "oracle token vectors: verifier" npx tsx "$PIPE/checks/_tokens.ts" verifier
ws_green packages/authz
finish P1-01
