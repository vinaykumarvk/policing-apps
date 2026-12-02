# AP KAVACH P02 — Gate DDL foundation + DB role split (domain DBs): phase-executor evidence

*Branch `ap-kavach-p02` (sandbox, not pushed), based on `feat/ap-kavach-p01` @ `1f10ff6`. Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Phase verdict from the executor: **ESCALATED — implementation committed; `checks/p02.sh` RED on P02-X2 and P02-X3 only, each failure traced to one of four oracle contradictions in `docs/reviews/P02-escalation.md`.** Gate is `human`.*

## 1. Phase-executor block

```text
objective: Ship packages/ai-signoff (migrations 001 + 003, aiSignoffMigrations, DB test harness) applied by the
  three domain apps after the shared migrations, the domain-DB runtime/migrator split (bootstrap.sql + byte-copied
  migrations-grants/grants.sql, <PREFIX>_MIGRATOR_DATABASE_URL), scripts/check-error-codes.mjs and check:licences,
  with every runtime-login destructive probe denied.
changed_files: §2
tests_run: §3
results: P02-X1, P02-X4, P02-X5, P02-G GREEN; P02-X2 RED (21/46 db cases), P02-X3 RED (9/48 probe lines) — all
  failures = escalation findings A–D; no other failure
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
| (this file) | AP KAVACH P02: evidence, escalation and manifest record |

## 2. Changed files

| Spec | Files |
|---|---|
| FR-012 §2, §3.1 (001 = byte copy; `cmp` empty) | `packages/ai-signoff/migrations/001_ai_signoff.sql` |
| FR-012 §3.2 (verbatim block + 3 header comment lines) | `packages/ai-signoff/migrations/003_runtime_grants.sql` |
| FR-012 §2 migration list helper (P02: `[001, 003]` for every app) | `packages/ai-signoff/src/migrations.ts`, `src/index.ts`, `package.json` (`@puda/ai-signoff`; peer `pg`), `tsconfig.json` |
| TH-DB-READY copy | `packages/ai-signoff/vitest.config.ts`, `src/test-global-setup.ts` (probes `DOPAMS_/FORENSIC_/SM_DATABASE_URL`: local, canonical DB name, superuser, gate tables present) |
| Tests | `packages/ai-signoff/src/__tests__/db.test.ts` (46 cases), `src/__tests__/migrations.test.ts` (8 cases) |
| FR-015 WP-6 bootstrap (LLD l.235–249 verbatim + header; passwords only psql vars) | `deploy/db-roles/bootstrap.sql` |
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
| same with `DOPAMS_MIGRATOR_DATABASE_URL` (bootstrapped DB) | connects as the migrator; `Fatal error: grants.sql (always-apply): permission denied to grant role "ai_signoff_runtime"` → escalation A |
| `npm --workspace packages/ai-signoff run test` | 33 passed / 21 failed (54); the 21 = 7 cases × 3 DBs, all escalation A–D |
| `node scripts/check-error-codes.mjs packages/ai-signoff` | `TG-ERROR-CLOSURE ok: 8 file(s), 20 emitted code literal(s)`; negative control (`RAISE EXCEPTION 'NOT_A_REAL_CODE'`) → exit 1 with file:line |
| `npm run check:licences` | `packages/ai-signoff -> 14 production package(s) checked, 0 violation(s)`; negative control `node scripts/check-licences.mjs apps/dopams-api` → 11 violations (BlueOak-1.0.0, `MIT*`, …), exit 1 |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | `PASS — all closure checks hold` |
| `bash docs/spec/ap-kavach/data-model/verify.sh` (×2 inside the check, ×1 before) | `RESULT: 233 passed, 0 failed` each |
| baseline (fresh copies from `*_tpl`) | dopams 388 passed + 3 skipped (pii-encryption integration: `PII_ENCRYPTION_KEY` unset) / 391; forensic 393/393; social-media 549/549; DB_READY ×3. One earlier forensic run had `TC-044` fail once (idempotency cache stored in `onResponse`, raced by the second inject; passes alone and in 2 re-runs; pre-existing, unrelated) |
| no test removed/skipped | `git diff --diff-filter=D --name-only 1f10ff6 -- '*__tests__*'` → empty; no `.skip`/`.only` added |

## 4. Check script — last output

Environment (all local throwaway): `DATABASE_SSL=false`, `DATABASE_URL`/`DOPAMS_DATABASE_URL=postgres://postgres:***@localhost:56201/dopams`, `FORENSIC_DATABASE_URL=…:56201/forensic`, `SM_DATABASE_URL=…:56201/social_media` (fresh copies of migrated + seeded templates); `P02_PROBE_{DOPAMS,FORENSIC,SM}_URL=postgres://{dopams,forensic,sm}_api:***@localhost:56202/<db>` (DBs migrated by the app scripts, then `bootstrap.sql` and `grants.sql` as the DBA — the migrate-as-migrator path is blocked by finding A).

`bash docs/spec/ap-kavach/pipeline/checks/p02.sh` at HEAD `add726f`, 2026-12-02 14:26 (logs `docs/spec/ap-kavach/pipeline/logs/checks/p02-20261202-142617/`, gitignored):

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
  RED  P02-X2 ai-signoff build + db tests (exit non-zero; log: …/P02-X2.log)      Tests 21 failed | 25 passed (46)
  RED  P02-X3 runtime-login destructive-statement probes (exit non-zero; log: …/P02-X3.log)   39 ok, 9 RED
  ok   P02-X5 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P02-X5 DB_READY in all three suites
  ok   P02-G contracts/validate.py
  ok   P02-G error-code closure + licences
  HUMAN security-review: runtime logins never own objects / hold TRUNCATE-TRIGGER-REFERENCES-CREATE; passwords never committed
  HUMAN release (R2, operator): DBA runs deploy/db-roles/bootstrap.sql per DB; migrate jobs switch to <app>_migrator
== RED — P02 not complete ==
exit 1
```

### Exit criteria → evidence

| Criterion | Evidence |
|---|---|
| P02-X1 | `P02-X1.log` last line `RESULT: 233 passed, 0 failed` (both runs) |
| P02-X2 | `P02-X2.log`: 25 passed — TC-070 ×3, membership ×3, SQL invariants ×3, TC-071 ×3, TC-072 ×3, TC-078 ×3, TC-020 reachable rows ×3, TC-020 owner trigger layer ×3, TH-DB-READY ×1. 21 failed — migrate-as-migrator ×3 + TC-076 ×3 (A), TC-074 ×3 + TC-053 ×3 (B), TC-020 runtime trigger codes ×3 + TC-035 ×3 (C), TC-073 ×3 (D) |
| P02-X3 | `P02-X3.log`: 39 ok (connected as runtime login, TC-071 ai_output + audit, TC-072 TRUNCATE ai_signoff / CREATE TABLE / TRUNCATE + DROP audit, TC-078 ×2, TC-073 privilege check, 3 invariants — per DB); 9 RED = TC-074 INSERT/SELECT `ai_output_use` ×3 DBs (B: `relation "ai_output_use" does not exist`) + TC-073 `DELETE FROM audit_*` ×3 (D: legacy `DO INSTEAD NOTHING` rule) |
| P02-X4 | 3× `ok` (byte copy via the banner-anchored extraction) |
| P02-X5 | `P02-X5.log`: `database ready` ×3; 388+3 skipped / 393 / 549 passed, 0 failed |
| P02-G | `PASS — all closure checks hold`; `TG-ERROR-CLOSURE ok`; `TG-LICENCE ok` |

## 5. Traceability (TC / acceptance → test file:line; `packages/ai-signoff/src/__tests__/db.test.ts`)

| ID | Where | Status |
|---|---|---|
| TC-070 | `db.test.ts:153` | pass ×3 |
| TC-071 | `db.test.ts:236`; probe | pass |
| TC-072 | `db.test.ts:244`; probe | pass |
| TC-073 / AT-FR015-21 | `db.test.ts:253` (+ invariants `:212`); probe | RED — finding D (privilege part passes) |
| TC-074 | `db.test.ts:261`; probe | RED — finding B |
| TC-075 | — | not run (gap §7) |
| TC-076 | `db.test.ts:271` | RED — finding A |
| TC-077 | — | P05 (`startup-guard.ts` in P05 files_expected) |
| TC-078 | `db.test.ts:286`; probe | pass |
| FR-012 TC-020 | `db.test.ts:317` (reachable rows, pass), `:336` (runtime trigger codes, RED — C), `:348` (owner trigger layer, pass) | partial |
| FR-012 TC-035 | `db.test.ts:370` | RED — finding C |
| FR-012 TC-053 | `db.test.ts:300` | RED — finding B (other three statements pass) |
| WP-6 Runners | `db.test.ts:202` | RED — finding A |
| FR-012 §3.1 cmp / helper | `migrations.test.ts` | pass (8) |

## 6. Remaining risks

- **R-A (release-blocking for R2):** with LLD bootstrap as written, switching migrate jobs to `<app>_migrator` makes every container start fail (finding A). Do not run the R2 operator step until A is decided.
- **R-A' (R1 deploy of this branch):** the first migrate after deploying P02 runs 003 + grants.sql with the *current* DB login; it needs CREATEROLE (or superuser) for `CREATE ROLE ai_signoff_runtime` / `<prefix>_runtime`. Cloud SQL `cloudsqlsuperuser` members have it; a plain owner login does not, and then the container would not start. Operator to confirm the deployed DB login's attributes before R1.
- grants.sql emits one `WARNING: no privileges were granted for "<ltree fn>"` per extension function when run by a non-owner of the extension (harmless noise in migrate logs).
- `hasown` lockfile bump 2.0.2→2.0.4 (npm resolution during `npm install license-checker`), MIT, patch.

## 7. Verification gaps

- TC-075 (app suites as the runtime login) not run — `migration-runner.test.ts` needs CREATE on public.
- Docker images not built (Dockerfile edits verified by reading + local `node dist/migrate-runner.js`).
- Domain worker logins (`<prefix>_worker`) are created and joined to the group but no worker URL exists yet (env-contract gap noted in FR-015 WP-6).
- Fresh-DB migrate-as-migrator path only verified as failing (finding A) and, with the uncommitted candidate, as succeeding.

## 8. Human gate — what the operator must review

1. Decide findings A–D in `docs/reviews/P02-escalation.md` (A needs a role-design choice; B/C/D are oracle amendments).
2. Security review (plan review_criteria): runtime logins own nothing and hold no TRUNCATE/TRIGGER/REFERENCES/CREATE (`db.test.ts:212` pass ×3, probe INV lines ok); `ai_gate_enforce` is P12 (absent here); no privilege on `ai_output_use` (absent in P02 — B); passwords never committed (`bootstrap.sql` reads `:'migrator_password'` / `:'login_password'`; test passwords random per run, rolled back).
3. grants.sql copies byte-identical (P02-X4 ok ×3).
4. Release (R2, operator): DBA runs `deploy/db-roles/bootstrap.sql` per DB and switches migrate jobs to `<app>_migrator` — blocked until A is resolved; confirm R-A' before R1.

## 9. Token accounting

No per-phase budget in `phased-plan.yaml`; estimate recorded in `docs/spec/ap-kavach/manifest.json` (`phase_runs.P02`, `requirements.FR-012/FR-015` tokens, method turn-count-fallback).
