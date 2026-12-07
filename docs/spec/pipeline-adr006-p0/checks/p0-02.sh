#!/usr/bin/env bash
# P0-02 Service catalogue. Independent oracle (run by the driver).
source "$(dirname "$0")/_lib.sh"
echo "== P0-02 exit-criteria =="
oracle_guard
need_file "$CAT/services.json" 2000
need_file "$CAT/schemas/services.schema.json" 500
need_file "$CAT/index.ts" 200
need_file packages/api-integrations/src/__tests__/platform-catalogue.services.test.ts 800
grep -Eq 'platform-catalogue' packages/api-integrations/src/index.ts && grn "catalogue exported from src/index.ts" || red "src/index.ts does not export platform-catalogue"
[ -z "$(git diff --name-only "$BASE" -- apps domains; git ls-files --others --exclude-standard -- apps domains)" ] && grn "no edits to apps/ or domains/ since base (G-P0-001)" || red "apps/ or domains/ modified since base (G-P0-001)"
assert p0-02
pkg_green
finish P0-02
