# Test Specification: FR-001 — Green test baseline
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-001.md` v1 | Requirements: AC-001-1..4, CAV-008 (with AC-015-5) | Contracts: TH-DB-READY, TS-FR001-INT-01, TS-FR015-INT-01*

Every scenario must pass before FR-001 merges. "Existing" means the test already exists; FR-001 makes it pass without changing its expectation unless the row names an OD-n correction. "New" means the implementer adds it, in the file given.

## 1. Oracle for AC-001-2 (the 62 + hidden)
| Group | Tests that must pass | How | LLD ref |
|---|---|---|---|
| G1 | All 32 DOPAMS, 22 Forensic, 8 Social Media baseline failures (`docs/reviews/test-baseline-2026-12-01.md`) | Existing tests, after FX/TX fixes | §3.1, §3.2 |
| G2 | DOPAMS `notes.test.ts` suite: 6 tests run and pass (were blocked by `beforeAll`) | Existing | DS1 |
| G3 | 7 failures hidden by early returns or stripped fields (M01–M07) | Existing | §3.3 |
| G4 | 16 never-run tests, now on `DB_READY` (incl. U01 `GET /api/v1/reports`) | Existing, TX-12 | §3.4 |
| G5 | 3 DOPAMS `pii-encryption.integration` tests run (verification sets `PII_ENCRYPTION_KEY`) | Existing | §3.4 |
| G6 | Totals with §5's command: dopams **376/376**, forensic **377/377**, social-media **542/542**, 0 failed suites, 0 skipped, plus the new tests below | — | §1.2 |

## 2. White-box test cases

### 2.1 Migration runner: new file `apps/dopams-api/src/__tests__/migration-runner.test.ts`
Each test creates a scratch schema `fr001_rt_<random>` and a `pg.Pool` with `options: "-c search_path=fr001_rt_<random>"`. Fixture migration folders are written to `os.tmpdir()`. The test calls `runMigrations` (LLD A1) and drops the schema in `afterEach`. Gate: `it.skipIf(!DB_READY)`.

| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-001 | App before shared; namespaced keys | Integration | app dir `001_a.sql` (`create table t_app(x int)`), shared dir `001_a.sql` (`create table t_shared(y int)`) | `applied = ["001_a.sql","shared/001_a.sql"]` in that order; both tables exist; `_migrations` has both keys |
| TC-002 | Re-run is a no-op (AC-001-4) | Integration | run TC-001's sources twice | second call returns `applied = []`, `skipped = []`; no SQL executed (a third file that `raise`s is not reached because it is already recorded; record it before the 2nd run) |
| TC-003 | Shared failure is atomic | Integration | shared `002_bad.sql` = `create table t_half(z int); insert into t_half values ('x');` | rejects with message starting `shared/002_bad.sql:`; `t_half` does not exist; key absent from `_migrations` |
| TC-004 | Shared stays strict on an existing DB | Integration | pre-create a table; app source `tolerateExistingDb: true`; shared file fails | still rejects; shared key not recorded |
| TC-005 | Legacy tolerance kept for app files (prod runner) | Integration | pre-create a table; app `001_dup.sql` = `create table t_pre(x int)` where `t_pre` already exists; `tolerateExistingDb: true` | resolves; `skipped = ["001_dup.sql"]`; key recorded (today's `migrate-runner.ts` behaviour) |
| TC-006 | Non-transactional app files unchanged | Integration | app file containing its own `BEGIN; … COMMIT;` (as `061`/`062`) | applies, key recorded |

### 2.2 Schema repair (SQL in §5 script, section 2; must also hold after the suites run)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-010 | `custody_event` both shapes accepted | SQL | insert with `action` only; insert with `event_type` only | `event_type = action` on both rows (`CREATED|CREATED`, `VIEWED|VIEWED`) |
| TC-010b | Type required | SQL | insert with neither | error `CUSTODY_EVENT_TYPE_REQUIRED` |
| TC-011 | `refresh_jurisdiction_cache()` uses `parent_unit_id` | SQL | 3-level chain state → district → station | station has 2 ancestors; state has 2 descendants |
| TC-012 | `organization_unit.code` default | SQL | 2 inserts without `code` | 2 distinct codes matching `^OU-[0-9A-F]{12}$` |
| TC-013 | Sequences | SQL | — | `dopams_interrogation_ref_seq`, `dopams_dossier_ref_seq` exist |
| TC-014 | SM CHECK widened, not opened | SQL | insert `use_case='X_NOT_ALLOWED'` | `llm_system_prompt_use_case_check` violation; the app's 5 use cases still present |
| TC-015 | Shared objects present in each app DB | SQL | — | `config_governance`, `idempotency_cache`, `page_agent_audit_log`, `feature_flag`, `llm_provider_config`, `llm_system_prompt`, `connector_dead_letter` exist |
| TC-016 | Colliding tables keep the app shape (D-1) | SQL | — | `nl_query_log.query_text/status` and `model_prediction_log.model_id/input_hash` exist in all 3 DBs |
| TC-017 | Shared tracked once | SQL | after 2 migrate runs | exactly 4 `shared/%` rows; `NL_QUERY`/`PAGE_AGENT` prompts exactly once each |
| TC-018 | Upgrade path | Integration | DB built by the pre-FR-001 runner, then the new runner | applies only `066` (dopams), `068` (SM), and the 4 `shared/` files; second run 0 (§5.3) |

### 2.3 API white-box: new tests (in the files named)
| TC | Scenario | Type | Input | Expected | File |
|---|---|---|---|---|---|
| TC-020 | `toFenceRecord` Point | Unit | `{type:"Point",coordinates:[78.4867,17.385]}`, radius 500 | `{fenceType:"CIRCLE",coordinates:{center:{lng:78.4867,lat:17.385},radius_m:500}}` | `apps/{forensic,social-media}-api/src/__tests__/geofence-mapper.unit.test.ts` |
| TC-021 | `toFenceRecord` errors | Unit | Point without radius; Polygon with 5 numbers; Point with 3 numbers | `{error}` each (3 cases) | same |
| TC-022 | `toFenceRecord` Polygon | Unit | `[78,17,78.1,17,78.1,17.1]` | `POLYGON`, `[{lng:78,lat:17},{lng:78.1,lat:17},{lng:78.1,lat:17.1}]` | same |
| TC-023 | Geofence create persists a fence `checkPoint` can use | Integration | POST Point(78.4867,17.385, r=500), then `checkPoint(17.385, 78.4867)` via service import | 201; trigger list contains the fence | forensic `geofence.test.ts` (new `it`) |
| TC-024 | Geofence 400 | Integration | POST Point without radius | 400 `VALIDATION_ERROR` | same |
| TC-025 | `createRoleGuard` default and custom codes | Unit | guard without/with `{code:"SUPERVISOR_REQUIRED"}`, user lacking role | 403 `FORBIDDEN` / 403 `SUPERVISOR_REQUIRED` | `packages/api-core/src/__tests__/role-guard.test.ts` |
| TC-026 | Config roles shape | Integration | GET `/api/v1/config/roles` (each app) | every row has `role_key`, `role_label` = DB `display_name`, `is_active === true` | `config*.test.ts` (new `it` per app) |
| TC-027 | Task action on an existing task uses `assignee_user_id` | Integration | insert a `task` row (`role_id` = caller's role, `status='PENDING'`) for a real lead via `query`; POST `/tasks/:id/action` with an invalid action | 409 (reaches the engine, not 500) | dopams `task.test.ts` |
| TC-028 | Strict validation | Integration | SM POST `/api/v1/saved-searches` with an extra `foo` field | 400 `VALIDATION_ERROR` | SM `saved-search.test.ts` |
| TC-029 | Saved-search lifecycle (SM) | Integration | create → list → GET by id → DELETE | 201 with `created_by` = caller, `result_count` 0/null; list contains it; GET 200; DELETE then GET 404 | same |
| TC-030 | Supervisor close allowed for supervisor | Integration | supervisor token on an open case | not 403 | SM `case-timeline.test.ts` |
| TC-031 | DOPAMS dedup emits no null match fields | Integration | two subjects "Ravi Kumar Reddy" / "Ravi Kumar Redy" (analyst1), POST `/dedup/scan` `{minSimilarity:0.5}` | 200, `candidatesFound ≥ 1`; `SELECT count(*) FROM dedup_candidate WHERE match_fields @> '[null]'` = 0 | dopams `dedup.test.ts` |
| TC-032 | eCourts read types | Integration | create court case (0.35), GET by id and list | `confidence_score === 0.35` (number) in both; `subject_name` null when unlinked | dopams `ecourts.test.ts` |
| TC-033 | Interrogation PDF for an existing report | Integration | analyst1 creates subject and case, POST interrogation report, GET `/:id/pdf` | 200, `content-type: application/pdf`, body starts `%PDF` | dopams `interrogation.test.ts` |
| TC-034 | Jurisdiction create child + cache | Integration | POST unit A (STATE), POST unit B `parentId=A`, POST refresh-cache, GET units | B has `parent_id = A`, `level = 1`, `code` like `OU-%`; `jurisdiction_cache` row of A lists B as a descendant | dopams `jurisdiction.test.ts` |
| TC-035 | Unocross draft does not copy identifiers | Integration | create subject with `identifiers` (analyst1), create draft with it | 201; `content_jsonb.subjects[0]` has `subject_ref`, no `identifiers`/`aadhaar` keys | dopams `unocross-drafts.test.ts` |
| TC-036 | OCR thresholds | Integration | `/ocr/submit` with `lowThreshold 0.9`, `highThreshold 0.5` | 400 `VALIDATION_ERROR` | dopams `ocr-threshold.test.ts` |
| TC-037 | Custody chain carries the hash | Integration | evidence create (PDF), GET custody-chain | CREATED event `hash_after` = response `hash_sha256` | dopams `evidence-coc.test.ts` |
| TC-038 | Forensic alert-rule RBAC | Integration | examiner1 (FORENSIC_ANALYST) POST `/alert-rules` | 403 `FORBIDDEN`; admin POST with `severity:"URGENT"` → 400 `VALIDATION_ERROR`; admin list contains the created rule | forensic `alert-lifecycle.test.ts` |
| TC-039 | Forensic report transitions no longer blocked by MFA (publish step-up is FR-015) | Integration | case (owner set) → report → SUBMIT (examiner1) → APPROVE (supervisor1) → PUBLISH (supervisor1) | SUBMIT 200, APPROVE 200, PUBLISH 200 (no `MFA_REQUIRED` on any transition) | forensic `report-publish-validation.test.ts` |
| TC-040 | Forensic report reads | Integration | GET `/reports/:id` of TC-039's report; GET `/reports?state_id=PUBLISHED` | 200 `{report}` with `content_jsonb`; list contains it | forensic `report-approval.test.ts` |
| TC-040b | Forensic report reads: caller with no unit | Integration | user without `unit_id` → GET `/reports`; GET `/reports/:id` of TC-039's report | list 200 `{reports: [], total: 0}`; get 404 `REPORT_NOT_FOUND` | forensic `report-approval.test.ts` |
| TC-040c | Forensic report reads: PLATFORM_ADMINISTRATOR | Integration | PLATFORM_ADMINISTRATOR token → GET `/reports`; GET `/reports/:id` | 403 `FORBIDDEN` on both | forensic `report-approval.test.ts` |
| TC-040d | Forensic report reads: other unit (exact-unit scoping) | Integration | user of a different (even parent) unit → GET `/reports/:id` of TC-039's report; GET `/reports` | 404 `REPORT_NOT_FOUND`; list excludes it | forensic `report-approval.test.ts` |
| TC-041 | Forensic case owner validation | Integration | POST `/cases` `assignedTo` = random UUID | 400 `VALIDATION_ERROR` | forensic `crud.test.ts` |
| TC-042 | Forensic gallery joins through import_job | Integration | case + evidence + import_job + artifact (parser_version 'p-1') inserted via `query`; GET `/search/gallery?caseId=` | item `parserVersion === "p-1"` | forensic `gallery-view.test.ts` |
| TC-043 | Forensic finding list fields | Integration | insert an `ai_finding` with `evidence_refs`; GET `/cases/:id/findings` | row has `evidence_refs`, `confidence`; no `artifact_id` | forensic `finding.test.ts` |
| TC-044 | Idempotency now active (shared/005) | Integration | POST `/api/v1/cases` twice with the same `idempotency-key` (forensic, examiner1) | second response carries `x-idempotent-replayed: true` and the same `case_id` | forensic `crud.test.ts` |

### 2.4 CAV-008 (D-2)
| TC | Scenario | Type | Owner | Expected |
|---|---|---|---|---|
| TC-050 | Suites authenticate in the test env | Static | FR-001 | each `vitest.config.ts` has `env: { AUTH_DIRECT_LOGIN: "true" }` |
| TC-051 | Direct login off → 403 | Integration | FR-015, `apps/<api>/src/__tests__/direct-login.test.ts` | `vi.stubEnv("AUTH_DIRECT_LOGIN","false")`: `POST /api/v1/auth/login` → 403 `DIRECT_LOGIN_DISABLED`; LDAP login → 403 `DIRECT_LOGIN_DISABLED`; `GET /api/v1/auth/config` → `directLogin:false` (AC-015-5, TS-FR015-INT-01) |
| TC-052 | SSO is the way in | Integration | FR-015, same file | per-run Ed25519 key (jose); public JWK via `vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", …)`; EdDSA-signed launch token `{u:"admin",…,a:<slug>,e:now+60s,n:uuid}` → `POST /api/v1/auth/platform-sso` 200 with `token`; GET `/api/v1/auth/me` 200; replay of the same token → 401 `PLATFORM_SSO_TOKEN_REPLAYED`; a token signed by a different Ed25519 key, or an HS256 token, → 401 `PLATFORM_SSO_TOKEN_INVALID` |
| TC-053 | Flag cannot reach production | Unit | FR-015 | `NODE_ENV=production`, `AUTH_DIRECT_LOGIN=true` → startup throws `FATAL: AUTH_DIRECT_LOGIN=true is only allowed…`; `isDirectLoginEnabled()` false for NODE_ENV `production`/unset |

## 3. SQL invariants (run after the suites; each must return 0)
```sql
-- dopams
SELECT count(*) FROM custody_event WHERE action IS NULL OR event_type IS NULL OR action <> event_type;
SELECT count(*) FROM organization_unit o WHERE parent_unit_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM organization_unit p WHERE p.unit_id = o.parent_unit_id);
SELECT count(*) FROM dedup_candidate WHERE match_fields @> '[null]'::jsonb;
SELECT count(*) FROM _migrations GROUP BY filename HAVING count(*) > 1;             -- (each DB)
-- forensic
SELECT count(*) FROM geofence WHERE fence_type = 'CIRCLE' AND (coordinates->'center'->>'lat' IS NULL OR coordinates->>'radius_m' IS NULL);
SELECT count(*) FROM forensic_case WHERE state_id = 'ACTIVE' AND (assigned_to IS NULL OR case_type IS NULL);
-- social_media
SELECT count(*) FROM saved_search s WHERE NOT EXISTS (SELECT 1 FROM user_account u WHERE u.user_id = s.owner_id);
SELECT count(*) FROM geofence WHERE fence_type = 'CIRCLE' AND coordinates->'center' IS NULL;
```

## 4. Coverage checklist
- [x] Happy path per repaired route (G1, TC-023, 029, 033, 034, 039, 040)
- [x] Every error code the LLD introduces or restores: VALIDATION_ERROR (TC-024, 028, 036, 038, 041), FORBIDDEN (TC-025, 038), SUPERVISOR_REQUIRED (TC-025, S02), REPORT_NOT_FOUND (F14, TC-040b, TC-040d), CUSTODY_EVENT_TYPE_REQUIRED (TC-010b), DIRECT_LOGIN_DISABLED (TC-051)
- [x] Auth checks, valid and invalid role (TC-030/S02, TC-038, D06–D12 with analyst1)
- [x] Validation: required fields and format (TC-021, 024, 036, 041)
- [x] State transitions valid and invalid (TC-039; D29/D31, F16, M04, S08 per D-4)
- [x] Migration idempotency and atomicity (TC-002, 003, 017, 018)
- [x] SQL invariants defined (§3)
- [x] No test skipped (§5 asserts 0 skipped; static guard against `skipIf(!dbReady…)`)
- [x] AC-001-3 record present (§5 static check)

## 5. Verification commands

### 5.1 Prerequisites (repo root, once)
```bash
npm ci
npm run build:packages && npm --workspace packages/authz run build   # apps import @puda/api-core from dist — rebuild after Part C
for a in dopams-api forensic-api social-media-api; do (cd apps/$a && npx tsc -p tsconfig.json --noEmit) || echo "TYPECHECK FAIL $a"; done
```

### 5.2 Full verification: fresh DB, migrate ×2, seed ×2, invariants, suites, static guards
Save the script below as a scratch file (for example `/tmp/fr001-verify.sh`). Run it from the repo root with `ROOT=$PWD bash /tmp/fr001-verify.sh`. Port 55480 (`FR001_PORT` overrides) avoids `verify.sh`'s 55445/55446. The container `fr001-verify` is removed on exit. Expected final line: `RESULT: 46 passed, 0 failed`. On 2026-12-02 the FR-001 design, applied in a throwaway worktree, gave 45/46; the one failure was a check scanning test files, since fixed.

```bash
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
```

### 5.3 Upgrade path (TC-018)
Run against the commit before FR-001 lands (`BASE`) and the FR-001 head (`HEAD`).
```bash
BASE=<sha before FR-001>; P=55481; export PGPASSWORD=t
docker run -d --name fr001-upgrade -e POSTGRES_PASSWORD=t -p $P:5432 kavach-db:pg15 >/dev/null; sleep 8
git worktree add --detach /tmp/fr001-base "$BASE" && cp -R node_modules /tmp/fr001-base/ && for p in packages/*/dist; do cp -R "$p" "/tmp/fr001-base/$p"; done
for pair in dopams-api:dopams:DOPAMS forensic-api:forensic:FORENSIC social-media-api:social_media:SM; do IFS=: read -r app db pfx <<<"$pair"
  url=postgres://postgres:t@localhost:$P/$db; psql -h localhost -p $P -U postgres -qc "create database $db"
  (cd /tmp/fr001-base/apps/$app && env DATABASE_URL=$url ${pfx}_DATABASE_URL=$url DATABASE_SSL=false npx tsx scripts/migrate.ts >/dev/null)   # old runner
  (cd apps/$app && env DATABASE_URL=$url ${pfx}_DATABASE_URL=$url DATABASE_SSL=false npx tsx scripts/migrate.ts | grep 'Applied:')        # expect: dopams 066 + 4 shared; forensic 4 shared; SM 068 + 4 shared
  (cd apps/$app && env DATABASE_URL=$url ${pfx}_DATABASE_URL=$url DATABASE_SSL=false npx tsx src/migrate-runner.ts | tail -1)               # expect: Processed 0
done
docker rm -f fr001-upgrade; git worktree remove --force /tmp/fr001-base
```

### 5.4 Single-app loop while implementing
```bash
url=postgres://postgres:t@localhost:55480/dopams   # after §5.2 section 0–1, or any migrated+seeded DB
(cd apps/dopams-api && DATABASE_URL=$url DOPAMS_DATABASE_URL=$url DATABASE_SSL=false JWT_SECRET=t \
  PII_ENCRYPTION_KEY=fr001-test-only-pii-key-0123456789abcdef npx vitest run src/__tests__/jurisdiction.test.ts)
```
Re-running a suite on a DB it has already written to is not guaranteed to be green (content de-duplication, early returns, L-11). Rebuild the DB, or copy it from a template (`create database x template x_tpl`), before each full run.

### 5.5 Contract and repo gates touched by FR-001
```bash
python3 docs/spec/ap-kavach/contracts/validate.py          # TG-CONTRACTS (Q-3/Q-4 may add codes/paths)
npm run typecheck                                          # api-core + the three APIs
npm --workspace packages/api-core run test                 # TC-025
```
