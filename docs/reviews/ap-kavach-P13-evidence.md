# AP KAVACH P13 — Natural-language query over CCTNS (FR-004): phase-executor evidence

*Branch `ap-kavach-p13` (sandbox; not pushed), base `8fc239b` (`feat/ap-kavach-p01`). Date 2026-12-03. Executor: phase-executor (Claude Opus 5.5).*
*Executor verdict: **implementation complete; every criterion that needs no operator input is GREEN except two that are RED on the base commit too; escalated for the two missing operator inputs** (`docs/reviews/P13-escalation.md`).*

## 1. Phase-executor block

```text
objective: FR-004 NL query over CCTNS in kavach-api — live data dictionary, AST SQL validator, RLS-scoped read-only
  executor in the exact DATA_MODEL §3 sequence, rationale strictly after execution, query log, eval runner + sets,
  kavach-ui query console SCR-002 — plus AM-P07-NL (dopams/forensic NL query hierarchy-scoped).
changed_files: §2
tests_run: §3
results: §4 (check per criterion)
traceability_updates: §6 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §8
verification_gaps: §9
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `a8e77a4` | AM-P07-NL dopams + forensic NL query hierarchy-scoped, nl-query-scope tests |
| `53c02ee` | api-core pipeline authorizes before body validation; PII hints see result columns |
| `2830e9f` | kavach-api NL query over CCTNS — dictionary, AST validator, scoped executor, query log, routes (FR-004) |
| `ea932ff` | kavach-ui query console SCR-002 (en + te, mobile-first) and query-console e2e |
| `918139d` | TS-NFR-PERF-01 query-latency suite (NFR-1 p95, 100k synthetic FIRs, 10 users) |
| `3b3b5fa` | security review fixes (CTE scoping, derived-PII masking, repair text, browser cache, pool release) |
| (this file) | evidence, escalation, manifest record |

## 2. Changed files (LLD FR-004 section → file)

| LLD | Files |
|---|---|
| §6 dictionary (D-4.3, D-4.4, D-4.9) | `apps/kavach-api/src/query/dictionary.ts` (`discover` l.55: one READ ONLY txn under `SET LOCAL ROLE kavach_query`; fail-closed problems; `renderDictionary`; `allowTermsOf`; `columnHintsFor` + `derivedPiiColumns`), `dictionary-sql.ts` (catalog SQL, excluded schemas), `pii-hints.ts` (§6.5 rules) |
| §8 SU-SQL-VALIDATOR | `src/query/sql-validator.ts` (libpg-query `parseSync`; single `SelectStmt`; INTO / locking / data-modifying CTE → NOT_SELECT; lexically scoped CTE names; schema + table + function allow-lists; ParamRef; XML/TABLESAMPLE; UTF-8-safe `normalizedSql`; `wrapForExecution`), `sql-functions.ts` (A-5 list) |
| §9 SU-SCOPE-BINDER / executor (CAV-B07, D-4.5, D-4.6) | `src/query/scope-binder.ts` (`withBoundScope`: BEGIN → `bind_scope($1::ltree[])` → READ ONLY → `SET LOCAL statement_timeout` → `SET LOCAL ROLE kavach_query` → fn → COMMIT; scope paths validated; broken connection destroyed), `executor.ts` (wrapper re-validated, ONE extended-protocol statement, cap 200 + total) |
| §7.3 step 3 | `src/query/name-lookup.ts` (n-gram candidates; `quote_ident` identifiers; bound `text[]`; inside the caller's bound scope) |
| §7.1 / §9.4 / §10 | `language.ts`, `query-log.ts` (insert, keyset history, own get), `kavach-nl-deps.ts` (hook bundle; roles AUTH-KAV-QUERY-001; no regex fallback), `src/routes/query.routes.ts` |
| §4.4 / §4.6 | `src/app.ts` (gateway, parser init, dictionary refresh, `/ready` `dictionary` critical + `llm_gateway` non-critical, query routes) |
| §15 migration | `apps/kavach-api/migrations/004_query_fr004.sql` (history keyset index) |
| §5.5 prompts, §13 | `prompts/NL_TO_SQL.v1.txt`, `ANSWER_RATIONALE.v1.txt` (LLD text verbatim + `# fewshot-sha256:`), `prompts/fewshot/nl_to_sql.v1.json` (TUNING: 22 en + 11 te, each executed under scope on D-SIM-1K), `scripts/{sync-prompts,discover-schema,load-eval-sets,eval}.ts`, `src/evaluation/row-compare.ts`, `eval/sets/scope-escape.v1.json` (36 items: FX-004-01..15 + 21) |
| api-core (additive) | `packages/api-core/src/routes/nl-query-routes.ts`: authz in `preValidation`; `columnHints(tables, resultColumns, sql)`; arrays flattened before `maskRows`; class-22 repair text without values; placeholder substitution for standard literals only; failure logs a code only |
| §12 UI | `apps/kavach-ui/src/views/QueryConsole.{tsx,css}`, `components/query/{KavachAnswerCard,SqlDisclosure,QueryHistoryList,RouteBadge}.tsx`, `src/api/query.ts`, `src/App.tsx` (route `#/query`), `src/locales/{en,te}.ts` (+60 keys) |
| AM-P07-NL | `apps/{dopams,forensic}-api/src/{routes,services}/nl-query*.ts`, tests `src/__tests__/nl-query-scope.test.ts` |
| tests | `apps/kavach-api/test/{sql-validator,query,scope-escape,dictionary,pii-roundtrip,sealed-separation}.test.ts`, `test/helpers/query-env.ts`, `src/__tests__/perf/query-latency.test.ts`, `e2e/tests/kavach/query-console.spec.ts` |

Requirement-driven changes to existing tests (none weakened, skipped or deleted): `src/__tests__/migrate.test.ts` (+`004_query_fr004.sql` in the exact applied list; count 8 → 9); `src/__tests__/authz-matrix.test.ts` (the three query operations join the implemented set — their deny cells assert 403, allow cells assert "authorised" (never 401/403) because a successful answer needs a CCTNS DB and a valid body; full success paths in `test/query.test.ts`); `src/__tests__/skeleton.test.ts` (`/ready` now has the FR-004 §4.6 composition: `dictionary`, `llm_gateway`, against a real D-SIM-1K copy); `e2e/tests/kavach/kavach-fixtures.ts` (default mock for `GET /query/history`, which the console now calls).

Dependencies: `libpg-query ^16.2.0` (DEP-NPM-LIBPG-QUERY, MIT; resolved 16.8.3). No new error code (`QUERY_REJECTED` reasons, `LLM_UNAVAILABLE`, `VALIDATION_ERROR`, `FORBIDDEN`, `SCOPE_NOT_RESOLVED`, `RATE_LIMITED`, `NOT_FOUND`, `INTERNAL_ERROR` — all in error-taxonomy). No new env var. No state machine change. Every new route is in auth-matrix (AUTH-KAV-QUERY-001..003) and `query.run` is audited.

## 3. Tests run

Environment: throwaway containers only — kavach-api globalSetup (`p09-kavach-api-test` + `p10-kafka-test`, during development under temporary `p13-*` names), `p13-dev` (scratch D-SIM), `p13-puda` (127.0.0.1:57350), `kv-env-*` via `test-env.sh` (ports 57360/57361), all removed with volumes. No provider key in the environment; no real LLM call.

| Command | Result |
|---|---|
| `npm --workspace apps/kavach-api run test -- sql-validator query scope-escape` (P13-X1) | 3 files, 92/92 (check run `P13-X1.log`) |
| `npm --workspace apps/kavach-api run test -- dictionary pii-roundtrip skeleton authz-matrix migrate` | 8 files 193/194 on the first run after the security fixes (one test-expectation bug in the new F2 test, fixed); `pii-roundtrip` re-run 5/5 |
| `npm --workspace apps/kavach-api run test` (all, incl. FR-009 Kafka suites) | before the security fixes: 18 files, 218/221 — 3 failures were the then-unupdated P09 `/ready` + auth-matrix closure tests (updated, §2) and TC-004-58 (operator-blocked). The re-run after the fixes was invalidated by another session recreating the shared `p09-kavach-api-test` container mid-run (password failures in FR-009/FR-015 suites); the P13 subsets were re-run green afterwards (X1 above). |
| `npm --workspace apps/kavach-api run test:perf -- query-latency` (P13-X4) | no-model case: 50/50 answered, p95 2434 ms (100k FIRs, 10 users) ✓; NFR-1 case ✗ `operator input missing: no LLM API key` |
| `npm --workspace apps/kavach-api run eval -- --set SEALED` (P13-X2) | exit 1 `operator input missing: the held-out SEALED question set … is not present` |
| `npx playwright test --config=e2e/playwright.kavach.config.ts query-console` (P13-X3) | 39/39 (13 × mobile-en, mobile-te, desktop-en) |
| `npx playwright test --config=e2e/playwright.kavach.config.ts` (all kavach) | 99/99 |
| `npm --workspace packages/api-core run test` | 10 files, 131/131 |
| `npm --workspace apps/api run test` with a fresh migrated+seeded `puda` DB (P13-X5) | 11 failed / 821 passed / 151 skipped — the 11 = `docs/reviews/P08-puda-known-failures.txt` exactly (JSON diff: new [], fixed []) |
| `npm run test:dopams -- nl-query-scope && npm run test:forensic -- nl-query-scope` (P13-AM-P07-NL) | 6/6 and 5/5, DB-backed tests will run |
| `npm run test:dopams && test:forensic && test:social-media` (TS-FR001-INT-01) | 426/426, 440/440, 578/578 — `database ready: DB-backed tests will run` ×3 (after all api-core changes) |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | FAIL 1 problem — `TEST_HOOK_SLEEP_MS` (pre-existing on `8fc239b`, P10) |
| `node scripts/check-error-codes.mjs apps/kavach-api` | 5 literals, all pre-existing on `8fc239b` (P10 DLQ reasons) |
| `node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs` | 22 locale files 0 errors; 32 files scanned, 0 findings |
| CLAUDE.md `rg -U -n '<Field\b[^>]*?\slabel=\{t\(' apps/citizen/src -g '*.tsx'` | 0 |
| mobile-first static (no px breakpoints / no 100vh in `apps/kavach-ui/src`) | 0 / 0 |

## 4. Check script — exit criteria

`CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p13.sh` (run `p13-20261203-093305`, logs gitignored; env: test-env.sh on 57360/57361, `DATABASE_URL`=its puda DB, `KAVACH_UI_PREVIEW_PORT=57340`, no provider key):

```text
== P13 exit-criteria ==
  ok   apps/kavach-api/src/query/sql-validator.ts
  ok   apps/kavach-api/src/query/executor.ts
  ok   apps/kavach-api/src/routes/query.routes.ts
  ok   apps/kavach-api/scripts/eval.ts
  RED  missing/too-small: apps/kavach-api/eval/sets/sealed.v1.json
  ok   apps/kavach-api/migrations/004_query_fr004.sql
  ok   apps/kavach-ui/src/views/QueryConsole.tsx
  ok   e2e/tests/kavach/query-console.spec.ts
  ok   P13-X1 kavach-api sql-validator + query + scope-escape
  RED  P13-X2 eval SEALED (>= 45/50, real gateway, synthetic data) (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p13-20261203-093305/P13-X2.log)
  ok   P13-X3 playwright query-console
  RED  P13-X4 perf query-latency (NFR-1) (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p13-20261203-093305/P13-X4.log)
  RED  P13-X5 PUDA apps/api unaffected (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p13-20261203-093305/P13-X5.log)
  ok   P13-V api-core nl-query-routes.puda
  RED  P13-V contracts + error codes + locales (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p13-20261203-093305/P13-V.log)
  ok   dir apps/kavach-ui/src
  ok   P13-UI no px media-query breakpoints in apps/kavach-ui/src (0)
  ok   P13-UI no 100vh in apps/kavach-ui/src (0)
  ok   P13-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  ok   P13-AM-P07-NL dopams + forensic NL query return no out-of-scope rows
  HUMAN before exit (operator): LLM API key in env + held-out SEALED set (50) — approve only if the sealed set was never shown to the agent
  HUMAN reviewer: rationale from rows after execution; scope by RLS bind_scope; accuracy never repaired by editing the sealed set
== RED — P13 not complete ==
exit 1
```

| Criterion | Status | Evidence |
|---|---|---|
| P13-X1 | GREEN | `[THR-FR004-SCOPE-ESCAPE] items 36, out-of-scope rows 0, writes 0`; 3 files, 92/92 (check run `P13-X1.log`) |
| P13-X2 | RED — **operator-blocked** (E-1 key, E-2 SEALED set) | `eval --set SEALED` exit 1 with the operator-input message |
| P13-X3 | GREEN | 39/39 query-console (check log `P13-X3.log`) |
| P13-X4 | RED — **operator-blocked** (E-1, E-2): the NFR-1 case needs the real gateway; the no-model case passes (p95 2.4 s of the 15 s budget) | perf log above |
| P13-X5 | RED — pre-existing (11 PUDA failures since P08; 0 new) | §3 |
| P13-V api-core nl-query-routes.puda | GREEN | 9/9 within 131/131 |
| P13-V contracts + error codes + locales | RED — pre-existing only (validate.py `TEST_HOOK_SLEEP_MS`; P10 error literals); locales/i18n GREEN | §3 |
| P13-UI mobile-first static, citizen bilingual | GREEN | 0 / 0 / 0 |
| P13-AM-P07-NL | GREEN | 6/6 + 5/5 |
| file gate `eval/sets/sealed.v1.json` | RED — operator-blocked (E-2) | never created by the executor |

## 5. Security review (fresh-context subagent, read-only, on the diff `8fc239b..3b3b5fa~1`)

| ID | Sev | Finding | Fix (commit `3b3b5fa`) | Verified by |
|---|---|---|---|---|
| F1 | Medium | Validator collected CTE names statement-wide: `WITH pg_settings AS (SELECT * FROM pg_settings) …` and a CTE declared in a sub-query whitelisted the unqualified catalog relation elsewhere (reads pg_catalog as kavach_query; RLS not bypassed) | lexical CTE scoping in `sql-validator.ts` `walkSelect` (own body only if RECURSIVE, later siblings, declaring sub-query only) | `test/sql-validator.test.ts:160` (4 rejected, 4 legitimate CTE shapes accepted) |
| F2 | Medium-High | PII reached the LLM through aliased / computed / aggregated columns (`name_te AS who`, `upper(name_en)`, `string_agg`, CTE) — hints matched result names only; arrays were not masked | `derivedPiiColumns` AST fixpoint (`dictionary.ts`), `columnHints(…, sql)` in api-core, arrays/objects flattened before `maskRows`, default deny if unparsable | `test/pii-roundtrip.test.ts:100` (3 statements, canary absent from every payload) |
| F3 | Medium | Class-22 error text (e.g. 22P02 `invalid input syntax …: "<row value>"`) went into the repair prompt | class 22 → SQLSTATE + message with quoted parts replaced by `<value>` | `test/pii-roundtrip.test.ts:117` |
| F4 | Medium | Raw answers cached in `localStorage` indefinitely, not per user, not cleared on sign-out (shared field devices) | `sessionStorage`, keyed by user, 12 h max age, cleared on sign-out and session end | `e2e/tests/kavach/query-console.spec.ts:326` |
| F5 | Low | A failed ROLLBACK returned a broken connection to the pool | `c.release(err)` destroys it | `test/scope-escape.test.ts:172` |
| F6 | Info | Placeholder substitution inside `E'…'` / `U&'…'` literals | substitution only for standard literals | code review; `query.test.ts` / `pii-roundtrip.test.ts` substitution cases still pass |
| F7 | Info | Pipeline failure logged up to 120 chars of `err.message` | logs and stores a code / error name only | api-core suite 131/131 |
| F8 | Info | `load-eval-sets --compute-expected` rewrites the set file | documented operator-only (script header, escalation E-2) | — |

Checked and found sound by the reviewer: database layer (bind_scope EXECUTE only for the binder, SCOPE_ALREADY_BOUND, set_config / TEMP / public CREATE revoked, cctns_truth/outbox/scope/api unreadable, RLS on every transactional table incl. t_person), the exact read-only sequence, one extended-protocol statement, scope only from the verified session, name-lookup quoting/binding/scope, authorisation before validation, own-only history/get, per-user rate limit, masked storage, logs without question/rows/answer, sealed set absent from repo and prompts, keys from env only, no `dangerouslySetInnerHTML`, dopams path mode never runs LLM SQL, forensic/dopams user text always bound.

## 6. Traceability (test id → file:line)

| Case | Test |
|---|---|
| TC-004-12, -13 | `apps/kavach-api/test/query.test.ts:523`, `:560` |
| TC-004-14..-28 | `test/sql-validator.test.ts:21, 25, 31, 49, 59, 79, 92, 96, 102, 106, 110, 116, 124, 145, 150` |
| TC-004-29, -30, -32, -33 | `test/dictionary.test.ts:23, 67, 88, 50` |
| TC-004-31, -34..-44, -47..-57 | `test/query.test.ts:149, 46, 81, 102, 136, 160, 205, 225, 247, 257, 276, 288, 66, 310, 354, 371, 458, 380, 413, 436, 471, 489, 508` |
| TC-004-45, -46 | `test/pii-roundtrip.test.ts:57, 89, 138` |
| TC-004-58 | `test/sealed-separation.test.ts:30` (fails until E-2) |
| TC-004-59..-65 | `test/scope-escape.test.ts:46, 60, 76, 91, 143, 129, 120` |
| TC-004-66 | `scripts/eval.ts` `runSealed` (operator-blocked) |
| TC-004-67 | `test/query.test.ts:571` |
| TC-UI-004-01..10 | `e2e/tests/kavach/query-console.spec.ts:72, 113, 126, 148, 167, 195, 208, 235, 244, 274` |
| AT-FR004-01..-13 | via TC-004-34, -47, -35, -37, -38, `query.test.ts:192` (-08), -39, -61, -59/-60/-62, -63, -64 |
| AT-FR004-14 | `query.test.ts:288` (createNlQueryRoutes + no second llmRoute caller) |
| AT-FR004-15 | `dictionary.test.ts:67` |
| AT-FR004-16 | operator-blocked (eval SEALED) |
| AT-FR004-17 | `sealed-separation.test.ts:30` (operator-blocked) |
| AT-FR004-18..-26 | TC-004-52, -42, -43, -42 (retry), -48, -45, -44, -49, -54 |
| AT-FR004-27 | `src/__tests__/perf/query-latency.test.ts` (NFR-1 case operator-blocked) |
| AT-FR004-28 | `query.test.ts:341` |
| AT-FR004-E01..E07 | TC-UI-004-01..07 |
| AM-P07-NL | `apps/dopams-api/src/__tests__/nl-query-scope.test.ts`, `apps/forensic-api/src/__tests__/nl-query-scope.test.ts` |
| TS-AUTHZ-01 / TS-AUDIT-01 (query part) | `src/__tests__/authz-matrix.test.ts` (generated cells for AUTH-KAV-QUERY-001..003), `query.test.ts:310, 508` |

## 7. Operator before_exit inputs

| Input | Available | Effect |
|---|---|---|
| LLM API key (chat) for TS-FR004-ACC-01 | **no** | P13-X2 and the NFR-1 case of P13-X4 RED; real-gateway SCOPE_ESCAPE items (`eval -- --set SCOPE_ESCAPE`) not run |
| held-out SEALED question set (50) | **no** (never created or seen by the executor) | file gate, P13-X2, TC-004-58 RED |

## 8. Remaining risks

- **PPB-001 (open):** a Telugu-script name typed without a cue for a person OUTSIDE the caller's scope is not masked (LLD D-4.10 accepted residual); in-scope persons are caught by the scoped known-name lookup (`pii-roundtrip.test.ts:138`). Only synthetic data may reach a cloud LLM.
- Derived-PII detection over-approximates by output name (a collision masks more, never less); a column derived from PII through a construct the fixpoint does not model would rely on the gateway's name heuristics.
- `allowTerms` come only from masters with ≤ 300 rows (LLD); station names (901 rows) are therefore not allow-listed and may be masked as `[PERSON_n]` in prompts — the placeholder substitution restores them in SQL filters, but it may cost accuracy.
- dopams/forensic legacy mode (direct login, non-AP tenants) keeps the unscoped behaviour (out of AM-P07-NL); dopams network questions in path mode use direct links only.
- `CCTNS_DB_UNAVAILABLE` contract/LLD divergence (escalation E-4.1).

## 9. Verification gaps

- No real-provider call (by constraint): accuracy (≥ 45/50), real-gateway scope-escape items and NFR-1 p95 are unmeasured until the operator inputs arrive.
- `p13.sh` was run end-to-end with `CHECK_FULL=1` because the sealed-file pre-flight stops it otherwise.
- Telugu copy of the 60 new keys is the handoff text; new keys beyond the handoff (`query.sql_aria`, `query.your_question`, `query.history_saved_at`) are drafts pending native review (handoff A-007).

## 10. Token accounting

Recorded in `docs/spec/ap-kavach/manifest.json` → `phase_runs.P13` (turn-count fallback estimate).

## 11. Round 2 — after the conductor decisions (AM-004-1..4) and the P11 merge (2026-12-03)

Commits: `08a77ca` (AM-004-2 503 `CCTNS_DB_UNAVAILABLE` + Retry-After 30, outcome ERROR; AM-004-4 per-worktree test
containers `kv-kavach-api-test-<id>` / `kv-kafka-test-<id>` from a hash of the worktree path, `src/__tests__/test-slot.ts`),
`97cc928` (api-core §9.3 mapping test follows AM-004-2), `d0f8e98` (merge `feat/ap-kavach-p01` incl. P11: route lists /
migration list / app wiring / locales unioned), and the round-2 commit (merge-integration test fixes + this section).
AM-004-1 (UI composition) and AM-004-3 (fixture path): accepted, no change.

Merge-integration fixes (no assertion weakened): `src/__tests__/signoff-audit.test.ts` — the audited-route catalogue now
includes `kavachAskQuestion` and asserts its single `auditAction: "query.run"`; `src/__tests__/authz-matrix.test.ts` —
the generated row × role cells (now incl. FR-004 and FR-012 operations) exceeded the global 100/min per-IP limit from
one test IP (429 instead of 403/2xx), so the suite raises `RATE_LIMIT_MAX` for its own app (rate limiting itself is
asserted by TC-004-51).

Final clean run (only after no `kv-env-*` / `kv-verify-*` / `kavach-test*` containers were running):

- Full `npm --workspace apps/kavach-api run test` (after the two fixes): 21 files, 445/450. Failures: TC-004-58
  (operator-blocked, SEALED set) and 4 FR-009 `events.worker` child-process timing tests (timeouts waiting for the
  worker under machine load); `events.worker` re-run alone: 10/10, and it passed in the preceding full run
  (`final-full.log`, whose 12 other failures were the two merge-integration issues fixed above).
- `CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p13.sh` on a fresh test-env (run `p13-20261203-102343`):

```text
  RED  missing/too-small: apps/kavach-api/eval/sets/sealed.v1.json
  ok   P13-X1 kavach-api sql-validator + query + scope-escape          (92/92; 36 items, 0 out-of-scope rows, 0 writes)
  RED  P13-X2 eval SEALED (>= 45/50, real gateway, synthetic data)    (operator input missing: SEALED set)
  ok   P13-X3 playwright query-console
  RED  P13-X4 perf query-latency (NFR-1)                              (no-model case 50/50, p95 2622 ms; real-LLM case: no key)
  ..   PUDA passed=821 failed=11 known=11 new=0
  ok   P13-X5 PUDA: no new failures versus base
  ok   P13-V api-core nl-query-routes.puda
  ok   P13-V contracts + error codes + locales
  ok   P13-UI no px media-query breakpoints / no 100vh / citizen <Field label={t()}> (0 / 0 / 0)
  ok   P13-AM-P07-NL dopams + forensic NL query return no out-of-scope rows
== RED — P13 not complete ==   (exactly the three operator-input items)
```
