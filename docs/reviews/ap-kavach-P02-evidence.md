# AP KAVACH P02 — Gate DDL foundation + DB role split (domain DBs): phase-executor evidence

*Branch `ap-kavach-p02` (sandbox, not pushed), based on `feat/ap-kavach-p01` @ `1f10ff6`, merged with `feat/ap-kavach-p01` @ `20ef911` (amendments + P04). Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Phase verdict from the executor: **implementation complete, `checks/p02.sh` GREEN locally (2026-12-02 14:34, §4)** after the escalation (`docs/reviews/P02-escalation.md`, RESOLVED) was decided as amendments AM-P02-A..D. Gate is `human`.*

## 1. Phase-executor block

```text
objective: Ship packages/ai-signoff (migrations 001 + 003, aiSignoffMigrations, DB test harness) applied by the
  three domain apps after the shared migrations, the domain-DB runtime/migrator split (bootstrap.sql + byte-copied
  migrations-grants/grants.sql, <PREFIX>_MIGRATOR_DATABASE_URL), scripts/check-error-codes.mjs and check:licences,
  with every runtime-login destructive probe denied.
changed_files: §2
tests_run: §3
results: all exit criteria GREEN (P02-X1..X5, P02-G). First run (pre-amendment) was RED on X2/X3 only, every
  failure an oracle contradiction (findings A-D, escalated, resolved by AM-P02-A..D)
traceability_updates: §5 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §6
verification_gaps: §7
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `95624ac` | AP KAVACH P02: packages/ai-signoff — gate migrations 001/003, migration list helper, DB-level tests |
| `a6cce12` | AP KAVACH P02: migrate runners apply ai-signoff after shared, grants.sql every run, `<PREFIX>_MIGRATOR_DATABASE_URL` |
| `564f221` | AP KAVACH P02: deploy/db-roles/bootstrap.sql (DBA bootstrap, LLD FR-015 WP-6 verbatim) |
| `add726f` | AP KAVACH P02: global gates TG-ERROR-CLOSURE (check-error-codes.mjs) and TG-LICENCE (check:licences) |
| `8c6b4ce` | AP KAVACH P02: evidence, escalation (oracle contradictions A-D) and manifest record |
| `7f9579e` | Merge branch 'feat/ap-kavach-p01' into ap-kavach-p02 (amendments `20ef911` + P04; conflicts in package.json scripts and manifest.json resolved keeping both sides) |
| `4ecc75e` | AP KAVACH P02: apply amendments AM-P02-A..D (bootstrap group roles, P12 move, 42501 for runtime, legacy rule rows) |
| (this file) | AP KAVACH P02: evidence after amendments; escalation resolved |

## 2. Changed files

| Spec | Files |
|---|---|
| FR-012 §2, §3.1 (001 = byte copy; `cmp` empty) | `packages/ai-signoff/migrations/001_ai_signoff.sql` |
| FR-012 §3.2 (verbatim block + 3 header comment lines) | `packages/ai-signoff/migrations/003_runtime_grants.sql` |
| FR-012 §2 migration list helper (P02: `[001, 003]` for every app) | `packages/ai-signoff/src/migrations.ts`, `src/index.ts`, `package.json` (`@puda/ai-signoff`; peer `pg`), `tsconfig.json` |
| TH-DB-READY copy | `packages/ai-signoff/vitest.config.ts`, `src/test-global-setup.ts` (probes `DOPAMS_/FORENSIC_/SM_DATABASE_URL`: local, canonical DB name, superuser, gate tables present) |
| Tests | `packages/ai-signoff/src/__tests__/db.test.ts` (43 cases), `db-helpers.ts`, `migrations.test.ts` (8 cases); `ai-output-use.p12-pending.ts` (TC-074 + TC-053 ai_output_use clause, AM-P02-B — not collected in P02, P12 renames to `*.db.test.ts`) |
| FR-015 WP-6 bootstrap (LLD verbatim + AM-P02-A: group roles pre-created NOLOGIN, granted to the migrator WITH ADMIN OPTION; migrator NOCREATEROLE; passwords only psql vars) | `deploy/db-roles/bootstrap.sql` |
| FR-015 WP-6 grants (byte copy of schema-roles.sql "gate runtime" + "domain runtime") | `apps/{dopams,forensic,social-media}-api/migrations-grants/grants.sql` |
| FR-012-legacy §6 step 1 / FR-015 WP-6 Runners | `apps/{dopams,forensic,social-media}-api/{scripts/migrate.ts,src/migrate-runner.ts}`: app → shared → `aiSignoffMigrations(app)` (keys `ai-signoff/<file>`, strict, one txn each) → `grants.sql` every run; `<PREFIX>_MIGRATOR_DATABASE_URL` when set |
| runner support (backwards compatible) | `packages/api-core/src/migrations/runner.ts`: optional per-source `files`, per-run `alwaysApply` |
| wiring | `apps/*-api/package.json` (+`@puda/ai-signoff`), `Dockerfile.{dopams,forensic,social-media}-api` (build + ship ai-signoff dist, migrations, migrations-grants) |
| root | `package.json`: `build:packages` (+ai-signoff after api-core), `build:ai-signoff`, `check:error-codes`, `check:licences`, devDependency `license-checker@^25.0.1` (DEP-NPM-LICENSE-CHECKER); `package-lock.json` (also `hasown` 2.0.2→2.0.4, pulled by npm) |
| TG-ERROR-CLOSURE | `scripts/check-error-codes.mjs` |
| TG-LICENCE | `scripts/check-licences.mjs` (license-checker over the package-lock production closure of the AP KAVACH workspaces; pip-licenses when `services/analytics` exists) |

Beyond the literal files_expected (flagged for the reviewer): the api-core runner extension, the three Dockerfiles (without them the production images cannot apply 001/003/grants), `apps/*-api/package.json`, and `scripts/check-licences.mjs` (backs `check:licences`). No new third-party runtime dependency, no new error code, no route, no state-machine change.

## 3. Tests run (throwaway containers `p02-base` :56201 and `p02-gate` :56202, `kavach-db:dev`, removed afterwards)

| Command | Result |
|---|---|
| `npm run build:packages && npm --workspace packages/authz run build` | exit 0 |
| `npx tsc -p apps/{dopams,forensic,social-media}-api/tsconfig.json --noEmit`; `npm --workspace packages/api-core run typecheck` | clean ×4 |
| `npx vitest run --root packages/api-core` | 29 passed |
| app `scripts/migrate.ts` ×2 on fresh DBs (superuser) | run 1 `Applied: ai-signoff/001_ai_signoff.sql`, `Applied: ai-signoff/003_runtime_grants.sql`, `Re-applied: grants.sql`, `Applied 72 / 53 / 75 new migration(s)`; run 2 `Applied 0 new migration(s)` + `Re-applied: grants.sql` (×3 apps) |
| compiled `node apps/dopams-api/dist/migrate-runner.js` (superuser URL) | `Processed 0 migration(s)` after `Re-applied: grants.sql` |
| pre-amendment: same with `DOPAMS_MIGRATOR_DATABASE_URL` | `permission denied to grant role "ai_signoff_runtime"` → escalation A |
| post-amendment: fresh DBs on :56202, `bootstrap.sql` then `scripts/migrate.ts` ×2 with `<PREFIX>_MIGRATOR_DATABASE_URL` (runtime URL deliberately bogus) | run 1 `Applied 72 / 53 / 75 new migration(s)`, run 2 `Applied 0 new migration(s)` (×3 apps) — the migrate-as-migrator path works |
| `npm --workspace packages/ai-signoff run test` | pre-amendment 33/54 (21 = findings A–D); **post-amendment 51 passed (51)** |
| `node scripts/check-error-codes.mjs packages/ai-signoff` | `TG-ERROR-CLOSURE ok: 8 file(s), 20 emitted code literal(s)`; negative control (`RAISE EXCEPTION 'NOT_A_REAL_CODE'`) → exit 1 with file:line |
| `npm run check:licences` | `packages/ai-signoff -> 14 production package(s) checked, 0 violation(s)`; negative control `node scripts/check-licences.mjs apps/dopams-api` → 11 violations (BlueOak-1.0.0, `MIT*`, …), exit 1 |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | `PASS — all closure checks hold` |
| `bash docs/spec/ap-kavach/data-model/verify.sh` (×2 inside the check, ×1 before) | `RESULT: 233 passed, 0 failed` each |
| baseline (fresh copies from `*_tpl`) | dopams 388 passed + 3 skipped (pii-encryption integration: `PII_ENCRYPTION_KEY` unset) / 391; forensic 393/393; social-media 549/549; DB_READY ×3. One earlier forensic run had `TC-044` fail once (idempotency cache stored in `onResponse`, raced by the second inject; passes alone and in 2 re-runs; pre-existing, unrelated) |
| no test removed/skipped | `git diff --diff-filter=D --name-only 1f10ff6 -- '*__tests__*'` → empty; no `.skip`/`.only` added |

## 4. Check script — last output

Environment (all local throwaway `kavach-db:dev` containers, removed afterwards): `DATABASE_SSL=false`, `DATABASE_URL`/`DOPAMS_DATABASE_URL=postgres://postgres:***@localhost:56201/dopams`, `FORENSIC_DATABASE_URL=…:56201/forensic`, `SM_DATABASE_URL=…:56201/social_media` (fresh copies of migrated + seeded templates); `P02_PROBE_{DOPAMS,FORENSIC,SM}_URL=postgres://{dopams,forensic,sm}_api:***@localhost:56202/<db>` — those DBs built the CAV-B05 way: `bootstrap.sql` as superuser, then each app's `scripts/migrate.ts` twice as `<prefix>_migrator`.

`bash docs/spec/ap-kavach/pipeline/checks/p02.sh` at HEAD `4ecc75e`, 2026-12-02 14:34 (logs `docs/spec/ap-kavach/pipeline/logs/checks/p02-20261202-143419/`, gitignored):

```text
== P02 exit-criteria ==
  ok   packages/ai-signoff/package.json
  ok   packages/ai-signoff/migrations/001_ai_signoff.sql
  ok   packages/ai-signoff/migrations/003_runtime_grants.sql
  ok   packages/ai-signoff/src/migrations.ts
  ok   deploy/db-roles/bootstrap.sql
  ok   scripts/check-error-codes.mjs
  ok   apps/dopams-api/migrations-grants/grants.sql
  ok   apps/forensic-api/migrations-grants/grants.sql
  ok   apps/social-media-api/migrations-grants/grants.sql
  ok   root script check:licences
  ok   P02-X4 dopams grants.sql byte copy
  ok   P02-X4 forensic grants.sql byte copy
  ok   P02-X4 social-media grants.sql byte copy
  ok   P02-X1 data-model/verify.sh run 1 (0 failed)
  ok   P02-X1 data-model/verify.sh run 2 (0 failed)
  ok   P02-X2 ai-signoff build + db tests
  ok   P02-X3 runtime-login destructive-statement probes
  ok   P02-X5 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P02-X5 DB_READY in all three suites
  ok   P02-G contracts/validate.py
  ok   P02-G error-code closure + licences
  HUMAN security-review: runtime logins never own objects / hold TRUNCATE-TRIGGER-REFERENCES-CREATE; passwords never committed
  HUMAN release (R2, operator): DBA runs deploy/db-roles/bootstrap.sql per DB; migrate jobs switch to <app>_migrator
== GREEN — P02 exit-criteria met ==
exit 0
```

### Exit criteria → evidence

| Criterion | Evidence |
|---|---|
| P02-X1 | `P02-X1.log` last line `RESULT: 233 passed, 0 failed` (both runs) |
| P02-X2 | `P02-X2.log`: `database ready: DB-backed tests will run`; `Tests 43 passed (43)` |
| P02-X3 | `P02-X3.log`: 39 `ok` lines, 0 RED, `GREEN — P02-X3 runtime-login probes` (per login: connected, TC-071 ×2, TC-072 ×3, TC-078 ×2, TC-073 privilege, 3 invariants; TC-074 lines moved to P12 by the amended probe) |
| P02-X4 | 3× `ok` |
| P02-X5 | `P02-X5.log`: `database ready` ×3; dopams 388 passed + 3 skipped (pii-encryption integration needs `PII_ENCRYPTION_KEY`) / 391, forensic 393/393, social-media 549/549 |
| P02-G | `PASS — all closure checks hold`; `TG-ERROR-CLOSURE ok`; `TG-LICENCE ok` |

## 5. Traceability (TC / acceptance → test file:line; `packages/ai-signoff/src/__tests__/db.test.ts`, each ×3 DBs)

| ID | Where | Status |
|---|---|---|
| TC-070 | `db.test.ts:32` | pass |
| WP-6 Runners (migrate as migrator: 003 + grants.sql) | `db.test.ts:81`; fresh-DB migrate ×2 as migrator (§3) | pass |
| SQL invariants (FR-015-tests) | `db.test.ts:91`; probe INV lines | pass |
| TC-071 | `db.test.ts:115`; probe | pass |
| TC-072 | `db.test.ts:123`; probe | pass |
| TC-073 / AT-FR015-21 (amended, AM-P02-D) | `db.test.ts:132`; probe privilege line | pass |
| TC-074 | `ai-output-use.p12-pending.ts` | moved to P12 (AM-P02-B) |
| TC-075 | — | not run (gap §7) |
| TC-076 | `db.test.ts:153` | pass |
| TC-077 | — | P05 (`startup-guard.ts` in P05 files_expected) |
| TC-078 | `db.test.ts:168`; probe | pass |
| FR-012 TC-020 (amended, AM-P02-C) | `db.test.ts:195` (trigger-guarded transitions), `:214` (no-privilege rows → 42501), `:226` (trigger codes as owner) | pass |
| FR-012 TC-035 (amended) | `db.test.ts:248` (runtime 42501), `:226` (owner AUDIT_APPEND_ONLY) | pass |
| FR-012 TC-053 | `db.test.ts:182`; ai_output_use clause in `ai-output-use.p12-pending.ts` | pass / P12 |
| FR-012 §3.1 cmp / helper | `migrations.test.ts` | pass (8) |

## 6. Remaining risks

- R-A resolved by AM-P02-A: after the DBA bootstrap the migrate jobs run as `<app>_migrator` (verified on fresh DBs, §3). The R2 operator step must use the amended `bootstrap.sql` (it now also creates the group roles).
- CAV-P02-D: legacy `DO INSTEAD NOTHING` audit rules stay until P12 replaces them with a raising trigger.
- cctns_sim (P03) bootstrap: the group set for a `cctns_sim_migrator` run is `ai_signoff_runtime` + `cctns_sim_runtime` by derivation; the cctns_sim groups (`cctns_writer`, `kavach_query`, …) are not pre-created — P03 should confirm its migrator path.
- **R-A' (R1 deploy of this branch):** the first migrate after deploying P02 runs 003 + grants.sql with the *current* DB login; it needs CREATEROLE (or superuser) for `CREATE ROLE ai_signoff_runtime` / `<prefix>_runtime`. Cloud SQL `cloudsqlsuperuser` members have it; a plain owner login does not, and then the container would not start. Operator to confirm the deployed DB login's attributes before R1.
- grants.sql emits one `WARNING: no privileges were granted for "<ltree fn>"` per extension function when run by a non-owner of the extension (harmless noise in migrate logs).
- `hasown` lockfile bump 2.0.2→2.0.4 (npm resolution during `npm install license-checker`), MIT, patch.

## 7. Verification gaps

- TC-075 (app suites as the runtime login) not run — `migration-runner.test.ts` needs CREATE on public.
- Docker images not built (Dockerfile edits verified by reading + local `node dist/migrate-runner.js`).
- Domain worker logins (`<prefix>_worker`) are created and joined to the group but no worker URL exists yet (env-contract gap noted in FR-015 WP-6).

## 8. Human gate — what the operator must review

1. Security review (plan review_criteria): runtime logins own nothing and hold no TRUNCATE/TRIGGER/REFERENCES/CREATE (`db.test.ts:91`, probe INV lines); the migrator holds ADMIN on the group roles only (AM-P02-A) and stays NOSUPERUSER/NOCREATEROLE/NOCREATEDB (`db.test.ts:32`); `ai_gate_enforce` and `ai_output_use` arrive in P12; passwords never committed (`bootstrap.sql` reads `:'migrator_password'` / `:'login_password'`; test passwords random per run and rolled back).
2. grants.sql copies byte-identical (P02-X4 ok ×3).
3. Release (R2, operator): DBA runs the amended `deploy/db-roles/bootstrap.sql` per DB and switches migrate jobs to `<app>_migrator`. Before R1: the first migrate after deploying this branch runs 003 + grants.sql with the current DB login, which needs CREATEROLE (or run bootstrap first) — confirm the deployed login's attributes.
4. The moved TC-074 / TC-053 clause (`ai-output-use.p12-pending.ts`) and CAV-P02-D are P12 obligations.

## 9. Token accounting

No per-phase budget in `phased-plan.yaml`; estimate recorded in `docs/spec/ap-kavach/manifest.json` (`phase_runs.P02`, `requirements.FR-012/FR-015` tokens, method turn-count-fallback).

## 10. Independent reproduction (coordinator request): `checks/lib/test-env.sh`

`docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh` (explicit coordinator exception to the pipeline/ rule, this file only) builds the same environment on throwaway `kv-env-apps` (:56501) and `kv-env-probe` (:56502) containers with run-time random passwords and `PII_ENCRYPTION_KEY`, and prints only `export` lines:

```bash
eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh up)" && bash docs/spec/ap-kavach/pipeline/checks/p02.sh; bash docs/spec/ap-kavach/pipeline/checks/lib/test-env.sh down
```

End-to-end run 2026-12-02 14:45 under macOS `/bin/bash` 3.2.57 (`bash -n` clean): `== GREEN — P02 exit-criteria met ==`, exit 0 (logs `p02-20261202-144526/`): X2 43/43; X3 39 ok; X5 dopams **391/391** (the PII key now enables the 3 pii-encryption tests), forensic 393/393, social-media 549/549; `down` removed both containers and is a no-op when re-run. Refusals verified: `KV_ENV_HOST=10.0.0.5 … up` and `DOCKER_HOST=tcp://1.2.3.4:2375 … down` exit 1.
Note: `data-model/verify.sh` uses fixed container names `kv-verify-*` and ports 55445/55446; two earlier runs went RED on P02-X1 only (connection refused / deadlock / password failures) while another executor's verify.sh shared those names. A standalone re-run gave 233/0. Run phase checks one at a time per host.
