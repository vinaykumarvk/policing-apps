# AP KAVACH P03 — CCTNS simulator: schema, generator, REST (FR-002 + FR-003): phase-executor evidence

*Branch `ap-kavach-p03` (sandbox, not pushed), based on `feat/ap-kavach-p01` @ `1047793`. Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*FINAL (2026-12-02, after amendments AM-002-1..10 on feat/ap-kavach-p01): **`checks/p03.sh` is GREEN** on fresh
containers (`docs/spec/ap-kavach/pipeline/logs/checks/p03-20261202-191454/`, exit 0).*

| Item | Result |
|---|---|
| P03-X1 | ok |
| P03-X2 | 115/115 |
| P03-X3 | 15/15 (cctns_sim_api and kavach_api denied cctns_truth) |
| P03-X4 | 27/27 |
| P03-X5 | 100 000 FIRs in 20 s |
| P03-X6 | verify.sh 233 passed / 0 failed; validate.py PASS |
| P03-G | error closure + licences ok |
| TC-019 (100 k) | PASS |
| TC-026 (fresh holdout seed 44 / 20 000) | precision 0.897, recall 0.867 |

*Final parameters: careers_per_fir 0.26 (planted 0.6947 N, ceiling 0.70 N), p(PRP index | R/N) 0.40/0.04, R
co-accused p 0.5, p(prior | R) 0.95, R extras 1 + Poisson(1.0); holdout via the drift rule. The escalation
`docs/reviews/P03-escalation.md` is RESOLVED, with rounds 1–5 recorded there. The sections below describe the first
run. They remain accurate for files, design notes and traceability, but this banner supersedes the check output
in §4.*

*Update (round 3, 2026-12-02): after AM-002-1..8 the check is RED only on TC-026 (holdout precision 0.940, recall 0.613); see P03-escalation.md "Round 3". Original verdict below.*
*Phase verdict from the executor: **ESCALATED. `checks/p03.sh` is RED on P03-X2 only**, with 2 of 115 test cases
failing (TC-019 calibration, TC-026 learnability). Both are oracle conflicts inside LLD FR-002 / FR-010 and are set
out in `docs/reviews/P03-escalation.md` (E-1, E-3). Every other criterion is ok. No oracle was edited and no
generator parameter was tuned.*

## 1. Phase-executor block

```text
objective: apps/cctns-simulator — cctns_sim schema (001 byte copy + no-op 002..005), deterministic synthetic
  generator (seed 42 golden hash, calibration, planted signals, Telugu + English names, 26 districts), OAuth2 REST
  interface per openapi.yaml, truth isolation proven as the runtime logins.
changed_files: §2
tests_run: §3
results: P03-X1 ok, X2 RED (TC-019, TC-026 = escalation E-1, E-3), X3 ok, X4 ok, X5 ok (17-18 s), X6 ok, G ok
traceability_updates: §5 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §6
verification_gaps: §7
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `359cb92` | AP KAVACH P03: cctns_sim schema (001 byte copy, 002-005 no-ops, grants), data files, deterministic generator and loader (FR-002) |
| `e5736e1` | AP KAVACH P03: CCTNS simulator REST interface, OAuth2 client store, fault injection, openapi.yaml + contract suite (FR-003) |
| `cef25e4` | AP KAVACH P03: FR-002 tests (TC-001..034), golden seed-42 fixture, TH-DB-READY harness, injector, dictionary, naming lint |
| `cce7702` | AP KAVACH P03: FR-003 tests (TC-001..041), Dockerfile.cctns-simulator, GENERATOR_CARD.md |
| (this file) | AP KAVACH P03: evidence, escalation, manifest record |

## 2. Changed files (all new unless marked)

| Spec | Files |
|---|---|
| FR-002 §3.2, DATA_MODEL §12 | `migrations/001_cctns_schema.sql` (`cmp` with `schema-cctns-sim.sql`: identical); `002..005_*.sql`, which are no-ops (`SELECT 1` + comment) because 001 already contains their statements |
| schema-roles.sql "cctns_sim runtime" | `migrations-grants/grants.sql` (byte copy from the banner to EOF; applied by `migrate.ts` on every run) |
| FR-002 §3.1, §3.5 | `scripts/migrate.ts`, `scripts/bootstrap-roles.sql` (local/test only; it pre-creates the 4 group roles and grants them to the NOCREATEROLE migrator WITH ADMIN OPTION, the AM-P02-A pattern for the P02 finding, and applies the pg_catalog revokes as superuser) |
| FR-002 §4 | `data/{ap-districts,ap-hierarchy,crime-heads,acts-sections,names,calibration,hour-profile,modus-operandi}.json` (`calibration.json` = NCRB CII 2022 AP Vol I T1A.4/1A.5 counts with column and page per leaf); `scripts/build-hierarchy.ts` (901 stations, 10 withheld) |
| FR-002 §5 | `src/generator/{prng,alias,verhoeff,calendar,masters,careers,planting,background,records,load,card,index}.ts`; `scripts/{generate,dump-canonical,inject,data-dictionary,lint-naming}.ts`; `GENERATOR_CARD.md`; `docs/data-dictionary.md` |
| FR-003 | `src/{config,db,errors,faults,paging,server}.ts`, `src/oauth/{client-store,token,routes,require-scope}.ts`, `src/routes/{firs,persons,changes,health}.ts`, `scripts/{hash-secret,extract-openapi,start-local,local-env}.ts`, `openapi.yaml` (generated; valid OAS 3.1 per @readme/openapi-parser), `Dockerfile.cctns-simulator` |
| Tests | `src/__tests__/*.test.ts` (15 files, 115 cases), `src/__tests__/helpers.ts`, `src/test-global-setup.ts`, `vitest.config.ts`, `vitest.contract.config.ts`, `test/contract/{cctns.contract.test.ts,global-setup.ts}`, `test/fixtures/golden-seed-42-firs-1000.sha256` |
| wiring | `apps/cctns-simulator/{package.json,tsconfig.json}`; `package-lock.json` (modified: devDependency `@readme/openapi-parser` 2.7.0, DEP-NPM-OPENAPI-CONTRACT-TEST, MIT) |

Design notes and deviations, flagged for the reviewer:
- No `@puda/api-core` dependency. `errors.ts` reproduces the ENV-API-CORE envelope of `sendApiError` and `db.ts` the
  `resolveSslConfig` logic. FR-003 D-1 says the simulator does not use createApp; this also avoids linking the
  platform JWT stack.
- The rate limit (600/min per client, `Retry-After`) is a small in-process limiter instead of `@fastify/rate-limit`.
  With the plugin, the order of route-level preHandlers relative to the bearer guard was not dependable, and the
  limit is keyed by the token `sub`.
- E-2 interpretation: planted volumes × `min(1, N/100000)`. See the escalation.
- `GET /cctns/v1/health` alias exists for the check's readiness probe (E-5).
- Local fallback (`scripts/local-env.ts`): when the job/runtime URLs are unset and NODE_ENV ≠ production, `generate`,
  `start`, `dictionary` and the test harness use throwaway `kavach-db:dev` containers `p03-cctns-sim-{test,dev,perf}`
  on 127.0.0.1:56341-56343. Passwords are generated at container start and kept only in the container's env; login,
  token and client secrets are HMAC-derived on demand. Nothing is written to disk.
- Withheld-coordinate stations: an FIR whose drawn precision is `O` at such a station is stored as `S`, because no
  point can be given there.
- Holdout prior FIRs dated in the train period use registration serials from 90001, so they never collide with train
  `fir_reg_num`s (UNIQUE).

## 3. Tests run

| Command | Result |
|---|---|
| `npx tsc -p apps/cctns-simulator/tsconfig.json --noEmit` | clean |
| `npm --workspace apps/cctns-simulator run test -- prng verhoeff generator` | 17 passed (with paging/config: 28) |
| `npm --workspace apps/cctns-simulator run test -- calibration truth planted-signal` | 8 passed, **2 failed** (TC-019, TC-026 → E-1, E-3) |
| `npm --workspace apps/cctns-simulator run test -- child-bump truth-isolation` | 26 passed |
| `npm --workspace apps/cctns-simulator run lint:naming` / `data-dictionary -- --check` | `[NAMING] ok: 17 cctns tables, 93 columns`; `[DICTIONARY] ok` |
| `npm --workspace apps/cctns-simulator run build-hierarchy -- --check` | `ok … districts=26 stations=901 coords_withheld=10` |
| `npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 100000 --profile train` | 17-19 s wall (planning 1-2 s, load ~6 s); 100 000 FIRs, 272 680 persons, 7 055 repeat offenders, 78 hotspots, 1 590 anomaly cells |
| dry run (100k) vs `dump-canonical` of the loaded DB | manifests EQUAL (scratch probe; TC-007 asserts the same at 1k) |
| `npm … run test -- oauth firs persons changes paging config` / `fault-injection` | 59 passed / 6 passed |
| `npm … run start` + `CCTNS_SIM_BASE_URL=http://localhost:8090/cctns/v1 npm … run test:contract` | 26 passed |
| `npx tsx apps/cctns-simulator/scripts/extract-openapi.ts --check` | `[OPENAPI] ok` |
| `bash docs/spec/ap-kavach/data-model/verify.sh` | `RESULT: 233 passed, 0 failed` (after `npm run build:packages` in this worktree, see §6) |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | `PASS — all closure checks hold` |
| `node scripts/check-error-codes.mjs apps/cctns-simulator` | `TG-ERROR-CLOSURE ok: 65 file(s), 5 emitted code literal(s)` |
| `npm run check:licences` | `apps/cctns-simulator -> 80 production package(s) checked, 0 violation(s)` |
| no test deleted / skipped | new workspace; no `.skip` / `.only` / `skipIf` (`grep -rn "\.skip\|\.only\|skipIf" apps/cctns-simulator/src apps/cctns-simulator/test` → none) |

## 4. Check script — last output

Env: no exported variables. The check self-provisions through the local fallback: test harness `p03-cctns-sim-test`
(fresh per run, removed at teardown), server `p03-cctns-sim-dev`, PERF `p03-cctns-sim-perf`, and verify.sh's own
`kv-verify-*` (none of the other executor's containers were running). Logs:
`docs/spec/ap-kavach/pipeline/logs/checks/p03-20261202-161824/` (gitignored).

```text
== P03 exit-criteria ==
  ok   apps/cctns-simulator/package.json
  ok   apps/cctns-simulator/openapi.yaml
  ok   apps/cctns-simulator/migrations/001_cctns_schema.sql
  ok   apps/cctns-simulator/migrations-grants/grants.sql
  ok   apps/cctns-simulator/test/fixtures/golden-seed-42-firs-1000.sha256
  ok   apps/cctns-simulator/test/contract/cctns.contract.test.ts
  ok   Dockerfile.cctns-simulator
  ok   P03-X1 001_cctns_schema.sql byte-identical to schema-cctns-sim.sql
  RED  P03-X2 cctns-simulator test (all) (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p03-20261202-161824/P03-X2.log)
  ok   P03-X3 truth-isolation as runtime logins
  ok   P03-X4 contract test (CCTNS_SIM_BASE_URL=http://localhost:8090/cctns/v1)
  ok   P03-X5 generate --seed 42 --firs 100000 --profile train
  ok   P03-X5 generate took 18s (<= 1800)
  ok   P03-X6 data-model/verify.sh + contracts/validate.py
  ok   P03-G error-code closure + licences
  HUMAN release: NCRB 2022 share confirmation (O-3); Telugu native review of names/districts/heads (O-2); seasonality source (O-1)
== RED — P03 not complete ==
```

| Criterion | Satisfying output (log in the dir above) |
|---|---|
| P03-X1 | `cmp -s` exit 0 |
| P03-X2 | `P03-X2.log`: `Tests 2 failed \| 113 passed (115)`. Failing: `calibration.test.ts` TC-019, `planted-signal.test.ts` TC-026 (E-1, E-3) |
| P03-X3 | `P03-X3.log`: `Tests 15 passed (15)`, which covers `cctns_sim_api` and `kavach_api` (+ `SET ROLE kavach_query`) → 42501 on all 4 truth tables; `kavach_analytics` reads |
| P03-X4 | `P03-X4.log`: `Tests 26 passed (26)` |
| P03-X5 | `P03-X5.log` last line `{"run_id":"5b3f7207-…","firs":100000,…,"duration_s":17.6,"loaded":true}`; `generate took 18s`. The host is not the 4-vCPU reference (Apple laptop) |
| P03-X6 | `P03-X6.log`: `RESULT: 233 passed, 0 failed` + `PASS — all closure checks hold` |

## 5. Traceability (TC → test file)

FR-002-tests (all under `apps/cctns-simulator/src/__tests__/`): TC-001..003 `prng.test.ts`; TC-004 `verhoeff.test.ts`;
TC-005, 006, 007, 008, 009, 010, 017, 029, 030, 031 `generator.test.ts`; TC-019, 020 `calibration.test.ts` (TC-019
**RED**); TC-021..025 `truth.test.ts`; TC-026 `planted-signal.test.ts` (**RED**); TC-011..016, 018, 027, 033, 034 +
SQL invariants `child-bump.test.ts`; TC-028 `truth-isolation.test.ts`; TC-032 = P03-X5.
FR-003-tests: TC-001..009, 038, 041 `oauth.test.ts`; TC-010..020 `firs.test.ts`; TC-021..023 `persons.test.ts`;
TC-024..030 + SQL invariants `changes.test.ts`; TC-031..033, 035..037 `fault-injection.test.ts`; TC-034
`config.test.ts`; TC-039 `test/contract/cctns.contract.test.ts`; TC-040 `extract-openapi.ts --check`.
Acceptance: AT-FR002-01/03(26 districts, ≥1 FIR)/05/06/07/16(invalid runs) `generator.test.ts`; -09 `verhoeff.test.ts`
+ `child-bump.test.ts`; -11/-15 `truth.test.ts`; -12 (first step) `truth-isolation.test.ts`; -13/-14
`calibration.test.ts`; AT-FR003-01/02 contract suite; -03/-04 `firs.test.ts` + contract; -05 `changes.test.ts`; -06
`persons.test.ts`/`firs.test.ts` + contract; -07 `fault-injection.test.ts`. Contradicting acceptance clauses
(AT-FR002-02, -03 "0 without coordinates", -10, -16 "--firs 10 loads") → escalation E-4.

## 6. Remaining risks

- **E-1 / E-3 open.** Calibration (PRP leaves +48–51 %) and learnability (recall 0.636) need spec amendments. The
  golden hash and `GENERATOR_CARD.md` must be regenerated after any §5.9 change.
- The golden hash embeds `params.node` = Node **major** (`26` on this host; D-7 "determinism for the same Node major").
  The repo pins `engines.node` 22.x, so on Node 22 the `generator_run` line, and therefore the golden, differs.
  Regenerate the fixture on the CI Node major.
- This worktree needed `npm install` (new devDependency), which creates a worktree-local `node_modules` whose
  `@puda/*` links point at the worktree packages. Domain `migrate.ts` (and so verify.sh) need
  `npm run build:packages && npm --workspace packages/authz run build` there first. That has been done in this
  worktree; a fresh checkout needs it as well (test-env.sh already does it).
- The NCRB transcription (O-3) and the Telugu strings (O-2) are unreviewed.

## 7. Verification gaps

- P03-X5 was timed on this laptop, not on the 4-vCPU reference host (THR-FR002-LOAD margin: 18 s vs 1 800 s).
- AT-FR002-08 (manual) and AT-FR002-12 steps 2–3 (query service, pg_stat_statements) belong to later phases.
- The domain suites (TS-FR001-INT-01) were not re-run: no domain app or shared package was touched (only the root
  `package-lock.json`).
