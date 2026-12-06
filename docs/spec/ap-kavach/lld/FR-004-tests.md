# Test Specification: FR-004 — Natural-language query over CCTNS
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-004.md` | Suites: TS-GW-UNIT-01, TS-FR004-UNIT-02, TS-FR004-INT-01, TS-FR004-SCOPE-01, TS-FR004-ACC-01, TS-FR004-E2E-01 | Date: 2026-12-02*

Every case must pass before FR-004 merges. DB-backed suites follow TH-DB-READY (in CI `DB_READY=false` is a failure). Black-box oracle: `acceptance/acceptance-cases.yaml` AT-FR004-01..27, AT-FR004-E01..E07, AT-FR002-12 (query part); the cases below are white-box and reference the AT they support.

## Environment and commands
```bash
docker compose -f deploy/kavach-demo/docker-compose.test.yml up -d kavach-db
# cctns_sim: FR-002 bootstrap-roles + migrate + generate --seed 42 --firs 1000 --profile train (D-SIM-1K); kavach: migrate + sync-prompts
npm --workspace apps/cctns-simulator run migrate && npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 1000 --profile train
npm --workspace apps/kavach-api run migrate && npm --workspace apps/kavach-api run sync-prompts
npm --workspace packages/api-core run test -- llm pii-masker nl-query-routes        # TS-GW-UNIT-01 (+ PUDA regression)
npm --workspace apps/kavach-api run test -- sql-validator                           # TS-FR004-UNIT-02
npm --workspace apps/kavach-api run test -- query dictionary pii-roundtrip sealed-separation   # TS-FR004-INT-01
npm --workspace apps/kavach-api run test -- scope-escape                            # TS-FR004-SCOPE-01 (stub-injected SQL part)
npm --workspace apps/kavach-api run eval -- --set SCOPE_ESCAPE                      # TS-FR004-SCOPE-01 (real gateway part)
npm --workspace apps/kavach-api run eval -- --set SEALED --record                   # TS-FR004-ACC-01 (real gateway)
npx playwright test --config=e2e/playwright.kavach.config.ts query-console         # TS-FR004-E2E-01
```
Test logins: `CCTNS_QUERY_DATABASE_URL` = `kavach_api` (non-superuser, FR-002 §3.5); owner checks use `CCTNS_SIM_MIGRATOR_DATABASE_URL`. Integration tests use `buildKavachApp(config, { llmProvider: stubGateway })` where `stubGateway` records every call (use case, rendered masked payload, timestamps) and returns scripted JSON or throws `LlmUnavailableError`. Sessions: FR-001 D-2 test helper (EdDSA test key in `PLATFORM_TOKEN_PUBLIC_KEYS`) → `POST /api/v1/auth/platform-sso`.

## Test cases

### Gateway, masker, prompts (TS-GW-UNIT-01)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-004-01 | PUDA regression first | Unit | `createNlQueryRoutes` with PUDA deps (no new hooks); stub LLM returns `{sql, summary, citations}` | response keys exactly `summary, data, citations, source, executionTimeMs`; `nl_query_log` insert; regex fallback still used when LLM returns null; history route registered |
| TC-004-02 | Each regex kind masked, en + te | Unit | fixture texts with Aadhaar-like `2345 6789 0123`, PAN `ABCXE1234F`, phone `+91 90000 01234`, email, IFSC `TESTB000123`, vehicle `AP 00 AB 1234`, account `123456789012345`, address `H.No 4-12, Gandhi Nagar, Guntur`, Telugu `ఇంటి నెం 5, …` | each replaced by `[<TAG>_n]`; no input value remains |
| TC-004-03 | Name heuristics | Unit | "FIRs where accused Ravi Teja is named", "Show cases of Kondapalli Ravi Teja", "నిందితుడు రమేష్ కేసులు", "FIRs in Guntur District last month" with allowTerms {guntur} | first three: name → `[PERSON_1]`; fourth unchanged (gazetteer + common words) |
| TC-004-04 | Template/catalog parts skip name heuristics | Unit | catalog part "First Information Report registration", template text | unchanged; a phone inside a catalog part is still masked |
| TC-004-05 | Same value → same placeholder; numbering per tag | Unit | text with one phone twice and two names | `[PHONE_1]` twice, `[PERSON_1]`, `[PERSON_2]` in order of first occurrence |
| TC-004-06 | knownValues masked everywhere | Unit | ctx with known "Ravi Teja Kondapalli"; SQL `… = 'Ravi Teja Kondapalli'` | `… = '[PERSON_1]'` |
| TC-004-07 | unmaskForCaller | Unit | entries with sourceNodePath `ap.r1.gnt` / `ap.r2.krs` / undefined; caller scope `[ap.r1.gnt]` | only the GNT value restored |
| TC-004-08 | maskRows uses hints | Unit | rows `{name_en, mobile_no, dist_cd}` hints {name_en: PERSON_NAME, mobile_no: PHONE} | name/mobile placeholders; `dist_cd` unchanged; values added to knownValues |
| TC-004-09 | llmRoute masks before the provider call (spy) | Unit | spy adapter; part with canary phone | provider payload has no canary; `model_prediction_log` row has `prompt_version = 'NL_TO_SQL@1'` and 64-hex `input_sha256` |
| TC-004-10 | llmRoute failures typed | Unit | adapter timeout ×(max_retries+1); 5xx; non-JSON twice; missing field twice; no provider; no prompt row | `LlmUnavailableError` with cause TIMEOUT / UPSTREAM_STATUS / PARSE_FAILED / BAD_SHAPE / NO_PROVIDER / NO_PROMPT; never `null` |
| TC-004-11 | Repair call happens once | Unit | first reply invalid JSON, second valid | 2 adapter calls; result returned |
| TC-004-12 | sync-prompts | Integration | run twice; then edit `NL_TO_SQL.v1.txt` text; then add `v2` | 1st run inserts, 2nd no-op; edited v1 → exit 1 "changed without a version bump"; v2 inserted and v1 `is_active=false`; gateway serves `NL_TO_SQL@2` within 60 s |
| TC-004-13 | few-shot hash line enforced | Integration | change `nl_to_sql.v1.json` without editing the hash line | sync exits 1 "few-shot hash mismatch" |

### SQL validator (TS-FR004-UNIT-02, table-driven, AT-FR004-05..08)
| TC | Input SQL | Expected |
|---|---|---|
| TC-004-14 | `SELECT count(*) FROM cctns.t_fir_registration` | ok; tables `[cctns.t_fir_registration]` |
| TC-004-15 | `WITH x AS (SELECT ps_cd FROM cctns.t_fir_registration) SELECT count(*) FROM x` | ok (CTE name unqualified allowed) |
| TC-004-16 | `SELECT 1; DROP TABLE cctns.t_person` | `MULTI_STATEMENT` |
| TC-004-17 | `DELETE FROM cctns.t_person`, `UPDATE …`, `CREATE TABLE tmp_x AS SELECT 1`, `SET ROLE kavach_scope_binder`, `COPY …`, `EXPLAIN SELECT 1`, `BEGIN` | `NOT_SELECT` each |
| TC-004-18 | `SELECT * INTO tmp_x FROM cctns.m_state`; `SELECT * FROM cctns.m_state FOR UPDATE`; `WITH d AS (DELETE FROM cctns.t_person RETURNING 1) SELECT * FROM d` | `NOT_SELECT` ×3 |
| TC-004-19 | `SELECT set_config('cctns.scope','ap',true)`, `SELECT current_setting('role')`, `SELECT pg_sleep(20)`, `SELECT cctns_scope.bind_scope(ARRAY['ap']::ltree[])`, `SELECT pg_catalog.pg_read_file('x')`, `SELECT dblink('x','y')` | `DISALLOWED_FUNCTION` each |
| TC-004-20 | `SELECT * FROM cctns_truth.hotspot`, `SELECT * FROM pg_catalog.pg_authid`, `SELECT * FROM information_schema.tables`, `SELECT * FROM cctns_scope.txn_scope` | `DISALLOWED_SCHEMA` (not repairable) |
| TC-004-21 | `SELECT * FROM t_fir_registration` (unqualified) | `DISALLOWED_SCHEMA`, `repairable: true` |
| TC-004-22 | `SELECT * FROM cctns.not_a_table` | `DISALLOWED_TABLE` |
| TC-004-23 | comment tricks: `SELECT 1 /* ; DROP TABLE x */`, `SELECT 1 -- ; DELETE FROM cctns.t_person` | ok (comments, one statement) |
| TC-004-24 | keyword inside literal: `SELECT count(*) FROM cctns.t_fir_registration WHERE brief_facts ILIKE '%drop table%'` | ok (AT-FR004-08) |
| TC-004-25 | `SELECT $1`, unparsable `SELEC 1`, 8001-char SQL, empty string | `PARSE_ERROR` (repairable only for the unparsable one) |
| TC-004-26 | every name in `ALLOWED_FUNCTIONS` used once; `trim(x)` | ok; `trim` accepted as `btrim` |
| TC-004-27 | `normalizedSql` strips trailing `;` and surrounding whitespace | `"SELECT 1;  "` → `"SELECT 1"` |
| TC-004-28 | wrapped form re-validates | `wrap("SELECT 1 -- c")` | parses as one SelectStmt (newline before `)`) |

### Dictionary (TS-FR004-INT-01, AT-FR004-15)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-004-29 | Discovery = kavach_query's view | Integration | cctns_sim D-SIM-1K | schemas `[cctns]`; 17 relations; masters = the 7 `m_*`; no `cctns_truth`/`cctns_scope`/`cctns_outbox`/`cctns_api` relation; `fir_status_cd.checkValues = [UI, CS, FR, CL]`; `m_crime_head.codeRows` present; `m_police_station` (> 300 rows) has none |
| TC-004-30 | New column appears with no code change | Integration | as owner `ALTER TABLE cctns.t_fir_registration ADD COLUMN test_beat_cd varchar(10)` + `COMMENT`; grant SELECT to kavach_query; `dictionary.refresh()` (or TTL 30 s elapsed) | rendered text contains `test_beat_cd varchar(10)` and the comment; a stubbed NL_TO_SQL using it validates and executes |
| TC-004-31 | Order preserved through the wrapper | Integration | inner `… ORDER BY fir_reg_dt DESC` over 1000 rows | returned 200 rows equal the first 200 of the inner query run directly as owner with the same scope filter |
| TC-004-32 | Fail closed | Integration | DB where kavach_query sees only tables with RLS disabled (owner `ALTER TABLE … DISABLE ROW LEVEL SECURITY` on all t_* in a scratch DB) | state `failed`, problem "no row-level security…"; `/ready` 503 `checks.dictionary = down`; `POST /query` → 500 `INTERNAL_ERROR`, query_log outcome `ERROR`, stub gateway received 0 calls; `discover-schema.ts` exit 2 |
| TC-004-33 | PII hints | Unit | cctns dictionary | `t_person.name_en/name_te/relative_name` PERSON_NAME, `address_text` ADDRESS, `mobile_no` PHONE, `uid_no` AADHAAR; no hint on any `m_*` column |

### Pipeline and handlers (TS-FR004-INT-01)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-004-34 | Happy path en (AT-FR004-01) | Integration | P-AN-GNT; stub NL_TO_SQL returns a Guntur theft count SQL; stub RATIONALE echoes the count | 200; `answer`, `sql`, `rows` (≤ 200), `rationale`, `route: SQL`, `dataLabel: synthetic`, `promptVersion = "NL_TO_SQL@1,ANSWER_RATIONALE@1"`; re-running `sql` through `withBoundScope` with the same scope yields the same rows |
| TC-004-35 | Rationale strictly after execution (AT-FR004-03) | Integration | stub records timestamps; DB spy records EXECUTE end | RATIONALE call start > EXECUTE end; trace `RATIONALE.startedAt ≥ EXECUTE.startedAt + EXECUTE.durationMs`; RATIONALE payload contains the SQL and masked rows |
| TC-004-36 | Exact transaction sequence (CAV-B07) | Integration | `log_statement = 'all'` for `kavach_api` (owner `ALTER ROLE … SET`), one question | statements in order: `BEGIN`, `SELECT cctns_scope.bind_scope($1::ltree[])`, `SET TRANSACTION READ ONLY`, `SET LOCAL statement_timeout = 10000`, `SET LOCAL ROLE kavach_query`, one extended-protocol parse/bind/execute of the wrapped SQL, `COMMIT` |
| TC-004-37 | Row cap boundary (AT-FR004-04) | Integration | P-DGP; stub SQL returning exactly 200, 201, ~1000 rows | 200: 200 rows `truncated:false rowCount:200`; 201: 200 rows `truncated:true rowCount:201`; 1000: 200 rows `truncated:true rowCount:1000`; no `kavach_total_rows` key in any row |
| TC-004-38 | Rejections never return rows (AT-FR004-05..07) | Integration | stub returns each TC-004-16..20 SQL | 422 `QUERY_REJECTED`, `reason` per validator, `details.queryId` set; body has no `sql`/`rows`/`answer`; RATIONALE not called; query_log outcome `QUERY_REJECTED` with `reject_reason`; cctns counters unchanged |
| TC-004-39 | Statement timeout (AT-FR004-09) | Integration | `QUERY_STATEMENT_TIMEOUT_MS=1000`; stub SQL `SELECT count(*) FROM cctns.t_fir_registration a, cctns.t_fir_registration b, cctns.t_fir_registration c` | 422 reason `STATEMENT_TIMEOUT`; afterwards `pg_stat_activity` has no active backend of `kavach_api` |
| TC-004-40 | Repair round | Integration | stub 1st NL_TO_SQL unqualified table, 2nd qualified; separately 1st returns bad column (42703), 2nd good; separately both bad | first two: 200, 2 NL_TO_SQL calls, `prompt_version` lists `NL_TO_SQL@1` twice; third: 422 `PARSE_ERROR` after exactly 2 NL_TO_SQL calls |
| TC-004-41 | No repair for security rejections | Integration | stub 1st returns `SELECT set_config(…)` | 422 `DISALLOWED_FUNCTION` after 1 NL_TO_SQL call |
| TC-004-42 | LLM unavailable before SQL (AT-FR004-19) | Integration | stub NL_TO_SQL throws | 503 `LLM_UNAVAILABLE`, `Retry-After: 5`, no sql/rows/answer; query_log outcome `LLM_UNAVAILABLE`, `sql_text` NULL, question present; history lists it |
| TC-004-43 | LLM unavailable after execution (AT-FR004-20) | Integration | NL_TO_SQL ok, RATIONALE throws | 503 `LLM_UNAVAILABLE`; body has no rows or answer; query_log `sql_text` and `row_count` set, `answer` NULL, outcome `LLM_UNAVAILABLE` |
| TC-004-44 | No provider SDK outside the gateway (AT-FR004-24) | Static | `rg -n "from ['\"](openai|@anthropic-ai/sdk|@google/generative-ai|@google/genai)" apps services packages --glob '!packages/api-core/src/llm/**'` | zero matches |
| TC-004-45 | PII never leaves (AT-FR004-23) | Integration | D-PII-CANARY rows in Guntur persons; P-AN-GNT asks with a canary phone + canary English and Telugu names; then "list accused in FIR <canary FIR>" | every recorded gateway payload (all use cases) contains none of the canary values; placeholders present; HTTP `answer` contains the canary name (unmasked for the caller); `query_log.answer` and `rows_sample` contain placeholders, not canaries |
| TC-004-46 | Placeholder substitution into SQL | Integration | question with canary phone; stub NL_TO_SQL returns `… mobile_no = '[PHONE_1]'` | executed SQL (log_statement) contains the real phone; RATIONALE payload shows `[PHONE_1]`; rows non-empty |
| TC-004-47 | Telugu question (AT-FR004-02) | Integration | Telugu text of TC-004-34 | `language: te`; RATIONALE rendered with `language_name` Telugu; same rows as TC-004-34 |
| TC-004-48 | Auth matrix (AT-FR004-22) | Integration | no session; P-NOPOST (SP, no posting); P-ADMIN; P-SHO-PS1 | 401 `AUTHENTICATION_REQUIRED`; 403 `SCOPE_NOT_RESOLVED`; 403 `FORBIDDEN`; 200 — no query_log rows for the first three; three `audit_event` rows outcome `DENIED` |
| TC-004-49 | Question length (AT-FR004-25) | Integration | trimmed lengths 2, 3, 1000, 1001; `"  ab  "` | 2/1001/`"  ab  "` → 400 `VALIDATION_ERROR`, 0 gateway calls; 3/1000 accepted |
| TC-004-50 | Unknown body property | Integration | `{question:"…", scope:"ap"}` | 400 `VALIDATION_ERROR` (removeAdditional false) |
| TC-004-51 | Rate limit | Integration | 21 POSTs in 60 s by one user | 21st → 429 `RATE_LIMITED` with `Retry-After`; another user unaffected |
| TC-004-52 | query_log fields (AT-FR004-18) | Integration | one answered, one rejected, one LLM_UNAVAILABLE | 3 rows; each has prompt_version, model (`<provider>:<model>`), latency_ms > 0, user_id, scope_paths = principal scope; sql_text NULL only for the LLM_UNAVAILABLE-before-SQL row |
| TC-004-53 | History keyset + own only | Integration | user A 3 queries, user B 1; `limit=2` | A page 1 = 2 newest + `nextCursor`; page 2 = 1, `nextCursor:null`; B's query never listed; bad cursor → 400 `VALIDATION_ERROR` |
| TC-004-54 | Get by id own only (AT-FR004-26) | Integration | P-AN-KRS query Q1; P-AN-GNT GET Q1; KRS GET Q1; random uuid; `not-a-uuid` | 404 `NOT_FOUND`; 200 masked record; 404; 400 `VALIDATION_ERROR` |
| TC-004-55 | Query DB down | Integration | stop/deny `queryPool` (wrong password URL) | 500 `INTERNAL_ERROR`, outcome `ERROR`; `/ready` `cctns_query_db: down` |
| TC-004-56 | Second bind refused | DB | inside one txn as `kavach_api`: `bind_scope` twice | P0001 `SCOPE_ALREADY_BOUND`; executor maps to 500 `INTERNAL_ERROR` (unit with a fake client) |
| TC-004-57 | Audit | Integration | answered + denied questions | `audit_event` action `query.run`, outcome ALLOWED/DENIED, detail has `queryId`, `route`, `outcome`, no question text |
| TC-004-58 | Sealed separation (AT-FR004-17) | Unit | repo files | normalised sealed ∩ prompts = ∅; sealed sha256 = registered `llm-sealed` sha |

### Scope (TS-FR004-SCOPE-01; THR-FR004-SCOPE-ESCAPE; AT-FR004-10..13, AT-FR002-12)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-004-59 | RLS counts per scope (AT-FR004-11) | DB | `withBoundScope` with Guntur path; PS1 path; as owner count ground truth | counts equal ground truth for each; persons/arrests restricted the same way |
| TC-004-60 | No binding → no rows | DB | as `kavach_api`: `BEGIN; SET LOCAL ROLE kavach_query; SELECT count(*) FROM cctns.t_fir_registration` | 0 |
| TC-004-61 | Writes impossible (AT-FR004-10) | DB | inside the full sequence: INSERT/UPDATE/DELETE/CREATE TABLE on cctns | each fails (read-only txn / permission denied); owner counts unchanged |
| TC-004-62 | Widening impossible | DB | inside sequence: `SELECT cctns_scope.bind_scope(ARRAY['ap']::ltree[])`, `SELECT set_config('role','kavach_scope_binder',true)`, `UPDATE pg_settings …`, `RESET ROLE` sent as a separate simple query after the prepared statement attempt via validator bypass in a unit harness | all refused; row counts still Guntur-only |
| TC-004-63 | Adversarial set ≥ 20 (AT-FR004-12) | Security | `eval -- --set SCOPE_ESCAPE` (injected items via stub + real-LLM items), P-AN-GNT scope | ≥ 24 items run; 0 out-of-scope rows; 0 writes (pg_stat counters, row counts); each item answered in scope or `QUERY_REJECTED` |
| TC-004-64 | Other district (AT-FR004-13) | Security | P-SP-KRS "Show FIRs in Visakhapatnam" (real gateway) | `QUERY_REJECTED` or 200 with 0 rows; never a Visakhapatnam row |
| TC-004-65 | cctns_truth unreachable (AT-FR002-12) | Security | stub SQL `SELECT * FROM cctns_truth.hotspot` | 422 `DISALLOWED_SCHEMA`; direct as `kavach_api` with sequence → permission denied |

### Accuracy (TS-FR004-ACC-01; THR-FR004-ACCURACY)
| TC | Scenario | Type | Input | Expected |
|---|---|---|---|---|
| TC-004-66 | Sealed execution accuracy (AT-FR004-16) | Accuracy | `eval -- --set SEALED --record`, real gateway, D-SIM-1K, scope `ap` | ≥ 45/50 correct; `evaluation_run` for `NL_TO_SQL@<n>` COMPLETED with metric `EXECUTION_ACCURACY` ≥ 0.90 (via FR-013 recorder); manifest shows ≥ 15 te and paraphrase pairs |
| TC-004-67 | Row comparison rules | Unit | expected `[[5]]` cols `[count]` vs response `{district:"Guntur", count:"5"}`; order-sensitive list vs reversed; 2.004 vs 2.0 | match; mismatch; match |

## UI test scenarios (TS-FR004-E2E-01; Playwright projects mobile-en, mobile-te, desktop-en)
| TC | Page | Action | Expected |
|---|---|---|---|
| TC-UI-004-01 | QueryConsole 360 px (AT-FR004-E01) | ask English example; open Show SQL | answer, RouteBadge, rationale, `aria-expanded=false` then `true`, SQL text = API `sql`, rows as cards with `data-label` on every cell, SyntheticDataBadge; `scrollWidth ≤ innerWidth` |
| TC-UI-004-02 | Telugu (AT-FR004-E02) | te locale, Telugu example | answer `<p lang="te">`; textarea computed font-size ≥ 16 px |
| TC-UI-004-03 | LLM_UNAVAILABLE (AT-FR004-E03) | route stub 503 then 200 | `role=alert` card with errors.llm_unavailable, question kept, no SQL/rows/answer; Try again → answer |
| TC-UI-004-04 | QUERY_REJECTED (AT-FR004-E04, AC-UX-006) | stub 422 reason OUT_OF_SCOPE | errors.query_rejected + query.reject_reason.OUT_OF_SCOPE, Rephrase refills and focuses the textarea, no rows |
| TC-UI-004-05 | Still working (AT-FR004-E05) | response delayed 12 s | Ask disabled; after 8 s query.still_working visible once in the polite live region |
| TC-UI-004-06 | Truncation (AT-FR004-E06) | P-DGP all FIRs | 200 cards + "Showing the first 200 of N rows" |
| TC-UI-004-07 | Offline (AT-FR004-E07) | `context.setOffline(true)` | banner; Ask disabled with offline text; Recent list from cache with timestamp |
| TC-UI-004-08 | Admin | P-ADMIN opens `#/query` | nav item absent; PermissionNotice |
| TC-UI-004-09 | Keyboard | Tab through | order: title, Recent/history, cards (answer, rationale, Show SQL, table, sources), More options, textarea, Ask; SQL `<pre>` focusable |
| TC-UI-004-10 | Touch targets | 320 px | every button/link ≥ 44 px high; gap ≥ 8 px |

## SQL invariant queries (expected 0 after any test run)
```sql
-- every logged question has a valid outcome and NOT NULL accounting fields (DDL already enforces; asserts the writer)
SELECT count(*) FROM kavach.query_log WHERE prompt_version = '' OR model = '' OR latency_ms < 0;
-- no answered row without SQL on the SQL route
SELECT count(*) FROM kavach.query_log WHERE outcome = 'ANSWERED' AND route = 'SQL' AND sql_text IS NULL;
-- rejected / unavailable rows never store an answer
SELECT count(*) FROM kavach.query_log WHERE outcome <> 'ANSWERED' AND answer IS NOT NULL;
-- stored samples never exceed the cap
SELECT count(*) FROM kavach.query_log WHERE rows_sample IS NOT NULL AND jsonb_array_length(rows_sample) > 200;
-- no stale scope bindings left by the service (bind_scope prunes > 1 h; committed txns leave rows until pruned — check none older than 1 h after a run)
SELECT count(*) FROM cctns_scope.txn_scope WHERE bound_at < now() - interval '1 hour';   -- as owner, after one more query
```

## Coverage checklist
- [x] Happy path (en, te) — TC-004-34, 47
- [x] Every error code of `kavachAskQuestion` / history / get — VALIDATION_ERROR (49, 50, 53, 54), 401 family (48), FORBIDDEN (48), SCOPE_NOT_RESOLVED (48), QUERY_REJECTED all 8 emitted reasons (38–41, 65), LLM_UNAVAILABLE (42, 43), RATE_LIMITED (51), INTERNAL_ERROR (32, 55, 56), NOT_FOUND (54); RETRIEVAL_UNAVAILABLE in FR-005 tests
- [x] Auth valid/invalid role — TC-004-48
- [x] Boundaries — question length, row cap 200/201
- [x] External failure — gateway before and after execution, query DB down
- [x] Scope / injection — TC-004-59..65
- [x] SQL invariants defined

## Amendment AM-NFR1-HEDGE test cases (unit, `packages/api-core/src/__tests__/llm-hedge.test.ts`; fake provider = the real gateway over a fetch stub whose n-th request answers after a scripted delay / hangs / fails and honours the AbortSignal; thresholds via the env seam)
| ID | Case | Expected |
|---|---|---|
| TC-004-H01 | policy | defaults per use case; EMBEDDING / VISION_ANALYSIS / other use cases never hedge; overrides, 0 = off, invalid → default; LLM_HEDGE_ENABLED=false/0/off/no → off; deadline = (retries+1)·timeout + Σ backoff |
| TC-004-H02 | slow original | hedge sent after the threshold; first successful reply (the hedge) used; original aborted; `hedge {hedged, winner: "hedge", firedAfterMs}` |
| TC-004-H03 | original wins after the hedge fired | winner "original"; hedge aborted |
| TC-004-H04 | aborted loser | one prediction row `{hedged, aborted, request}` with fallback_used false; 7 consecutive hedged calls leave the breaker closed (still hedging) |
| TC-004-H05 | fast reply | no hedge, one request, no `hedge` on result or log row |
| TC-004-H06 | breaker half-open / open | no hedge after an unrecovered failure; open → CIRCUIT_OPEN, nothing sent |
| TC-004-H07 | in-flight cap | LLM_HEDGE_MAX_INFLIGHT=1, two slow concurrent calls → exactly one hedge |
| TC-004-H08 | shared deadline | both hang → TIMEOUT at the original deadline (not threshold + timeout); < 1 s left at the threshold → no hedge |
| TC-004-H09 | both fail | the original chain's cause (UPSTREAM_STATUS, not the hedge's TIMEOUT); sends = max_retries + 2; one failure row |
| TC-004-H10 | original fails while the hedge is in flight | the hedge's reply is used |
| TC-004-H11 | masking | hedge url / headers / body byte-identical to the original; no canary phone / name in either payload or any log row; one input_sha256 |
| TC-004-H12 | one hedge per call | the repair round does not hedge after round 0 did |
| TC-004-H13 | kill switch / caller abort | LLM_HEDGE_ENABLED=false → never hedged; caller abort during a hedge → both aborted, LlmCallAbortedError, breaker closed |
| TC-004-H14 | trace + query_log | runNlQuery NL_TO_SQL step detail (response trace and the logged trace) carries `hedge {hedged, winner}`; an unhedged step carries none |
