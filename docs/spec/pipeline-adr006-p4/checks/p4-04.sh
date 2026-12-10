#!/usr/bin/env bash
# P4-04 Outbox, platform envelope and audit.event.v1 in every producer; CI gates (D-P4-4).
source "$(dirname "$0")/_lib.sh"
echo "== P4-04 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
SVCS="dopams,forensic,social-media,kavach,identity-postings,case-fir"
for a in dopams forensic social-media kavach platform case-fir; do
  d="apps/$a-api/src"
  src_has "$a enqueues audit.event.v1" "[\"'\`]audit\\.event\\.v1[\"'\`]" "$d"
  src_has "$a uses enqueueEvent" 'enqueueEvent' "$d"
  src_has "$a runs the api-core relay" 'createOutboxRelay' "$d"
  src_has "$a mounts /internal/outbox/sweep" '/internal/outbox/sweep' "$d"
  test_has "$a tests assert audit.event.v1 in the outbox" 'audit\.event\.v1' "apps/$a-api/src"
done
for a in dopams forensic social-media kavach case-fir; do
  git grep -lE --untracked 'event_outbox|outboxDdl' -- "apps/$a-api/migrations" "apps/$a-api/src" >/dev/null 2>&1 && grn "$a declares its event_outbox" || red "$a has no event_outbox migration"; done
git grep -lE --untracked 'event_outbox|outboxDdl' -- apps/platform-api/src/migrations apps/platform-api/src >/dev/null 2>&1 && grn "platform declares its event_outbox" || red "platform has no event_outbox migration"
no_outbox_copies
run "conformance CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB enforced ($SVCS)" node scripts/check-platform-conformance.mjs --enforce CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB --services "$SVCS"
run "conformance CF-HEALTH enforced (case-fir)" node scripts/check-platform-conformance.mjs --enforce CF-HEALTH --services case-fir
grep -E -- '--enforce[^\n]*CF-EVENT-ENVELOPE' .github/workflows/ci.yml | grep -q CF-AUDIT && grep -E -- '--enforce[^\n]*CF-EVENT-ENVELOPE' .github/workflows/ci.yml | grep -q CF-NO-CROSS-DB \
  && grep -E -- '--enforce[^\n]*CF-EVENT-ENVELOPE' .github/workflows/ci.yml | grep -q 'case-fir' && grep -E -- '--enforce[^\n]*CF-EVENT-ENVELOPE' .github/workflows/ci.yml | grep -q 'identity-postings' \
  && grn "CI enforces CF-EVENT-ENVELOPE, CF-AUDIT, CF-NO-CROSS-DB incl. case-fir and identity-postings" || red "ci.yml has no --enforce step for CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB over the six services"
run "conformance test suite" node --test scripts/__tests__/check-platform-conformance.test.mjs
pkg_build
run "packages/api-integrations build" npm --workspace packages/api-integrations run -s build
docker_ok || finish P4-04
kafka_up; pubsub_up
ws_green packages/api-core
api_green dopams forensic social-media case-fir kavach platform
finish P4-04
