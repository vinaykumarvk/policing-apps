#!/usr/bin/env bash
# FR-001 verification: fresh PG15 (kavach-db:pg15) → migrate ×2 → seed ×2 → SQL invariants → 3 suites, 0 failed / 0 skipped.
# Usage (repo root):  ROOT=$PWD bash fr001-verify.sh      Needs: docker, psql, node/npx, built packages.
set -uo pipefail
ROOT="${ROOT:-$(pwd)}"; PORT="${FR001_PORT:-55480}"; NAME=fr001-verify; export PGPASSWORD=t
OUT="${FR001_OUT:-$(mktemp -d)}"; pass=0; fail=0
ok()  { echo "PASS  $1"; pass=$((pass+1)); }
bad() { echo "FAIL  $1  -- $2"; fail=$((fail+1)); }
q()   { psql -h localhost -p "$PORT" -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -t -A -c "$2" 2>&1; }
cleanup() { docker rm -f -v "$NAME" >/dev/null 2>&1; }
trap cleanup EXIT; cleanup

# 0. database server (same image as data-model/verify.sh)
(cd "$ROOT/deploy/kavach-db" && docker build -q -t kavach-db:pg15 . >/dev/null) || { echo "image build failed"; exit 2; }
docker run -d --name "$NAME" -e POSTGRES_PASSWORD=t -p "$PORT:5432" kavach-db:pg15 >/dev/null
for i in $(seq 1 60); do pg_isready -h localhost -p "$PORT" >/dev/null 2>&1 && break; sleep 1; done; sleep 3
for db in dopams forensic social_media; do q postgres "create database $db" >/dev/null; done

APPS="dopams-api:dopams:DOPAMS forensic-api:forensic:FORENSIC social-media-api:social_media:SM"
envfor() { local url="postgres://postgres:t@localhost:$PORT/$2"; echo "DATABASE_URL=$url ${3}_DATABASE_URL=$url DATABASE_SSL=false"; }

# 1. AC-001-1 / AC-001-4: migrate twice (second run applies nothing), seed twice
for pair in $APPS; do IFS=: read -r app db pfx <<<"$pair"; E=$(envfor "$app" "$db" "$pfx")
  (cd "$ROOT/apps/$app" && env $E npx tsx scripts/migrate.ts >"$OUT/mig1-$db.log" 2>&1) && ok "migrate #1 $db" || bad "migrate #1 $db" "$(tail -1 "$OUT/mig1-$db.log")"
  (cd "$ROOT/apps/$app" && env $E npx tsx scripts/migrate.ts >"$OUT/mig2-$db.log" 2>&1)
  grep -q "Applied 0 new migration" "$OUT/mig2-$db.log" && ! grep -q "Applied:" "$OUT/mig2-$db.log" && ok "migrate #2 no-op $db" || bad "migrate #2 no-op $db" "$(grep -m1 'Applied' "$OUT/mig2-$db.log")"
  for n in 1 2; do (cd "$ROOT/apps/$app" && env $E npx tsx scripts/seed.ts >"$OUT/seed$n-$db.log" 2>&1) && ok "seed #$n $db" || bad "seed #$n $db" "$(tail -1 "$OUT/seed$n-$db.log")"; done
  n_shared=$(ls "$ROOT"/packages/api-core/src/migrations/shared/*.sql | wc -l | tr -d ' ')
  v=$(q "$db" "select count(*) from _migrations where filename like 'shared/%'"); [ "$v" = "$n_shared" ] && ok "$n_shared shared migrations recorded $db" || bad "shared recorded $db" "$v (expected $n_shared)"
  v=$(q "$db" "select count(*) from (values ('config_governance'),('idempotency_cache'),('page_agent_audit_log'),('feature_flag'),('llm_provider_config'),('llm_system_prompt'),('connector_dead_letter')) t(n) where to_regclass(n) is null")
  [ "$v" = 0 ] && ok "shared tables present $db" || bad "shared tables present $db" "$v missing"
  v=$(q "$db" "select count(*) from information_schema.columns where table_schema='public' and ((table_name='nl_query_log' and column_name in ('query_text','status')) or (table_name='model_prediction_log' and column_name in ('model_id','input_hash')))")
  [ "$v" = 4 ] && ok "colliding tables keep app shape $db" || bad "colliding tables keep app shape $db" "$v/4"
  v=$(q "$db" "select count(*) from llm_system_prompt where use_case in ('NL_QUERY','PAGE_AGENT')"); [ "$v" = 2 ] && ok "shared prompt seed once $db" || bad "shared prompt seed $db" "$v"
done

# 2. SQL white-box invariants (TC-010..TC-014)
D=dopams
v=$(q $D "begin; with e as (insert into evidence_item (file_name, uploaded_by) select 'tc010.pdf', user_id from user_account where username='admin' returning evidence_id),
 a as (insert into custody_event (evidence_id, action, actor_id) select evidence_id, 'CREATED', (select user_id from user_account where username='admin') from e returning event_type, action),
 b as (insert into custody_event (evidence_id, event_type, actor_id) select evidence_id, 'VIEWED', (select user_id from user_account where username='admin') from e returning event_type, action)
 select (select event_type||'|'||action from a)||','||(select event_type||'|'||action from b); rollback")
[ "$v" = "CREATED|CREATED,VIEWED|VIEWED" ] && ok "TC-010 custody_event columns sync both ways" || bad "TC-010 custody sync" "$v"
v=$(q $D "insert into custody_event (evidence_id, actor_id) values (gen_random_uuid(), null)"); echo "$v" | grep -q CUSTODY_EVENT_TYPE_REQUIRED && ok "TC-010b custody_event without type rejected" || bad "TC-010b" "$v"
v=$(q $D "begin;
 insert into organization_unit (unit_id, name, code) values ('00000000-0000-0000-0000-0000000000a1','TC State','TC-S');
 insert into organization_unit (unit_id, name, code, parent_unit_id) values ('00000000-0000-0000-0000-0000000000a2','TC District','TC-D','00000000-0000-0000-0000-0000000000a1');
 insert into organization_unit (unit_id, name, code, parent_unit_id) values ('00000000-0000-0000-0000-0000000000a3','TC Station','TC-P','00000000-0000-0000-0000-0000000000a2');
 select refresh_jurisdiction_cache();
 select array_length(ancestor_ids,1)||'/'||(select array_length(descendant_ids,1) from jurisdiction_cache where unit_id='00000000-0000-0000-0000-0000000000a1') from jurisdiction_cache where unit_id='00000000-0000-0000-0000-0000000000a3';
 rollback" | grep -v '^$' | tail -1)
[ "$v" = "2/2" ] && ok "TC-011 refresh_jurisdiction_cache ancestors/descendants" || bad "TC-011" "$v"
v=$(q $D "begin; insert into organization_unit (name) values ('TC default code 1'),('TC default code 2') returning code; rollback" | grep -c '^OU-[0-9A-F]\{12\}$')
[ "$v" = 2 ] && ok "TC-012 organization_unit.code default" || bad "TC-012" "$v"
v=$(q $D "select count(*) from pg_class where relkind='S' and relname in ('dopams_interrogation_ref_seq','dopams_dossier_ref_seq')"); [ "$v" = 2 ] && ok "TC-013 ref sequences" || bad "TC-013" "$v"
v=$(q social_media "begin; insert into llm_system_prompt (use_case, version, prompt_text) values ('X_NOT_ALLOWED', 99, 't'); rollback"); echo "$v" | grep -q llm_system_prompt_use_case_check && ok "TC-014 SM use_case CHECK still closed" || bad "TC-014" "$v"
v=$(q social_media "select count(*) from llm_system_prompt where use_case in ('CLASSIFICATION','TRANSLATION','NARCOTICS_ANALYSIS','RISK_NARRATIVE','INVESTIGATION_SUMMARY')"); [ "$v" -ge 1 ] 2>/dev/null && ok "TC-014b SM app prompts intact ($v)" || bad "TC-014b" "$v"

# 3. AC-001-2 / AC-001-3: suites — 0 failed, 0 skipped, DB_READY true
for pair in $APPS; do IFS=: read -r app db pfx <<<"$pair"; E=$(envfor "$app" "$db" "$pfx")
  (cd "$ROOT/apps/$app" && env $E NODE_ENV=test JWT_SECRET=fr001-test-secret PII_ENCRYPTION_KEY=fr001-test-only-pii-key-0123456789abcdef \
     npx vitest run --reporter=default --reporter=json --outputFile="$OUT/vitest-$db.json" >"$OUT/vitest-$db.log" 2>&1)
  grep -q "database ready: DB-backed tests will run" "$OUT/vitest-$db.log" && ok "DB_READY $db" || bad "DB_READY $db" "globalSetup did not report ready"
  r=$(node -e 'const r=require(process.argv[1]);console.log([r.numFailedTests,r.numFailedTestSuites,r.numPendingTests+r.numTodoTests,r.numPassedTests,r.numTotalTests].join(" "))' "$OUT/vitest-$db.json")
  read -r f fs sk p t <<<"$r"
  [ "$f" = 0 ] && [ "$fs" = 0 ] && ok "$app: 0 failed tests, 0 failed suites ($p/$t passed)" || bad "$app suite" "failed=$f failedSuites=$fs"
  [ "$sk" = 0 ] && ok "$app: 0 skipped" || bad "$app skipped" "$sk skipped"
done

# 4. static guards (AC-001-3 and regressions of this repair)
c=$(grep -rn "skipIf(!dbReady\|skipIf(!token" "$ROOT"/apps/{dopams,forensic,social-media}-api/src/__tests__ | wc -l | tr -d ' ')
[ "$c" = 0 ] && ok "no collection-time skip on dbReady/token" || bad "collection-time skips" "$c"
c=$(grep -rn --exclude-dir=__tests__ '"EXAMINER"\|"REVIEWER"' "$ROOT/apps/forensic-api/src" | wc -l | tr -d ' '); [ "$c" = 0 ] && ok "no non-existent forensic role keys" || bad "forensic role keys" "$c"
c=$(grep -l "removeAdditional: false" "$ROOT"/apps/{dopams,forensic,social-media}-api/src/app.ts | wc -l | tr -d ' '); [ "$c" = 3 ] && ok "strict AJV in 3 apps" || bad "strict AJV" "$c/3"
c=$(grep -l 'AUTH_DIRECT_LOGIN' "$ROOT"/apps/{dopams,forensic,social-media}-api/vitest.config.ts 2>/dev/null | wc -l | tr -d ' '); [ "$c" = 3 ] && ok "CAV-008 test env in 3 vitest configs" || bad "CAV-008 test env" "$c/3"
ls "$ROOT"/docs/reviews/fr-001-test-corrections-*.md >/dev/null 2>&1 && ok "AC-001-3 correction record present" || bad "AC-001-3 record" "docs/reviews/fr-001-test-corrections-<date>.md missing"
c=$(grep -c "packages/api-core/src/migrations/shared" "$ROOT"/Dockerfile.{dopams,forensic,social-media}-api | awk -F: '$2>0' | wc -l | tr -d ' '); [ "$c" = 3 ] && ok "Dockerfiles ship shared migrations" || bad "Dockerfiles" "$c/3"

echo; echo "RESULT: $pass passed, $fail failed   (logs: $OUT)"; [ "$fail" -eq 0 ]
