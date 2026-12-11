#!/usr/bin/env bash
# P5-01 Fingerprint chassis in api-core; entity-registry and read-models token audiences (D-P5-1).
# Oracle: _entity_probe.mjs chassis recomputes every normalization and HMAC with node:crypto and validates envelopes with
# the catalogue; authz mints both new audiences; platform-api grants them; api-core, authz and platform-api suites.
source "$(dirname "$0")/_lib.sh"
echo "== P5-01 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
[ -n "$(git ls-files --others --exclude-standard packages/api-core/src/entity; git ls-files packages/api-core/src/entity)" ] && grn "packages/api-core/src/entity/ exists" || red "no packages/api-core/src/entity/"
src_has "api-core index exports the entity chassis" 'entity' packages/api-core/src/index.ts
test_has "api-core tests cover the fingerprint chassis" 'createFingerprinter|normalizePhone' packages/api-core/src
src_has "authz access-token schema lists entity-registry" '"entity-registry"' packages/authz/src
src_has "authz access-token schema lists read-models" '"read-models"' packages/authz/src
src_lacks "no audience called read-side" '"read-side"' packages/authz/src apps/platform-api/src
test_has "authz tests mint the new audiences" 'entity-registry' packages/authz/src
src_has "platform-api grants entity-registry roles" 'entity-registry' apps/platform-api/src
src_has "platform-api grants the reviewer role" "[\"'\`]reviewer[\"'\`]" apps/platform-api/src
test_has "platform-api tests exchange a token for entity-registry" 'entity-registry' apps/platform-api/src
src_lacks "no app computes its own HMAC fingerprint (one chassis)" '(^|[^A-Za-z0-9_-])(phone|national_id|handle):\$\{' apps ':!apps/dopams-api/src/services/pii-field.ts'
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
FP_KEY="$ORACLE_FP_KEY" FP_KEY_ID="$ORACLE_FP_KEY_ID" node "$PIPE/checks/_entity_probe.mjs" chassis || fail=1
run "conformance test suite" node --test scripts/__tests__/check-platform-conformance.test.mjs
ws_green packages/api-core packages/authz apps/platform-api
finish P5-01
