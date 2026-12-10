#!/usr/bin/env bash
# P4-03 forensic.finding.v1 replaces dopams-sync (D-P4-3). The cross-service flow on real images is proven in P4-06.
source "$(dirname "$0")/_lib.sh"
echo "== P4-03 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
src_lacks "forensic reads no DOPAMS_API_URL" 'DOPAMS_API_URL' apps/forensic-api/src
src_lacks "forensic has no HTTP push to dopams" 'postToDopams|/api/v1/forensic-sync' apps/forensic-api/src
src_lacks "forensic makes no fetch/http call to a dopams URL" '(fetch|axios|request|got)\([^)]*[Dd]opams' apps/forensic-api/src
src_has "forensic enqueues forensic.finding.v1" "[\"'\`]forensic\\.finding\\.v1[\"'\`]" apps/forensic-api/src
src_has "forensic uses the api-core outbox" 'enqueueEvent' apps/forensic-api/src
src_has "dopams consumes with createEventConsumer" 'createEventConsumer' apps/dopams-api/src
src_has "dopams names forensic.finding.v1" "[\"'\`]forensic\\.finding\\.v1[\"'\`]" apps/dopams-api/src
src_has "dopams serves GET /api/v1/cases/:id/forensic-findings" '/api/v1/cases/:id/forensic-findings' apps/dopams-api/src
for a in dopams forensic; do new_migration "apps/$a-api/migrations/*" && grn "new $a migration added" || red "no new $a migration"; done
dm="$({ git diff --name-only --diff-filter=A "$BASE" -- 'apps/dopams-api/migrations/*'; git ls-files --others --exclude-standard -- 'apps/dopams-api/migrations/*'; } | sort -u)"
[ -n "$dm" ] && grep -q 'forensic_finding_link' $dm && grn "dopams migration creates forensic_finding_link" || red "no dopams migration creating forensic_finding_link"
test_has "forensic tests assert the finding event on a review transition" 'forensic\.finding\.v1' apps/forensic-api/src
test_has "dopams tests consume forensic.finding.v1" 'forensic\.finding\.v1' apps/dopams-api/src
no_outbox_copies
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
node "$PIPE/checks/_urlenv.mjs" >"$TMPD/urlenv" 2>&1; grep -q 'DOPAMS_API_URL read in apps/forensic-api' "$TMPD/urlenv" && red "forensic still reads DOPAMS_API_URL (independent scan)" || grn "independent scan: forensic reads no DOPAMS_API_URL"
docker_ok || finish P4-03
kafka_up; pubsub_up
api_green dopams forensic
finish P4-03
