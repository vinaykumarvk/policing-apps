# AP KAVACH P01 — Green test baseline (FR-001): phase-executor evidence

*Branch `feat/ap-kavach-p01` (sandbox; not pushed). Base `6d6e57d`. Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Phase verdict from the executor: **implementation complete, check script GREEN locally (see §4); gate is `human` — the conductor re-runs `checks/p01.sh`, and operator input Q-1 (UI smoke pass) is pending.***

## 1. Phase-executor block

```text
objective: Make the dopams, forensic and social-media API suites green on a fresh PG16 (deploy/kavach-db) database
  built only from repo migrations (app + packages/api-core shared) and seed — 0 failed, 0 skipped, DB_READY true —
  by applying the FR-001 FX/TX fixes, migrations 066/068, the shared-after-app runner (D-1), FX-16, and recording
  the operator-approved oracle corrections (OD-1..OD-4).
changed_files: see §2 (git diff --name-status 6d6e57d HEAD)
tests_run: see §3
results: dopams 391/391, forensic 393/393, social-media 549/549 passed, 0 failed, 0 skipped, DB_READY true on fresh DBs;
  api-core 29/29; checks/p01.sh — see §4
traceability_updates: §5 (docs/spec/traceability.json does not exist; mapping recorded here)
remaining_risks: §7
verification_gaps: §8
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `8074b6c` | AP KAVACH P01: shared migration runner (app then shared), 066/068, strict AJV, CAV-008 test env |
| `598ca51` | AP KAVACH P01: DOPAMS repairs FX-08..FX-14, analyst1 seed, TX-01..TX-06, TC-001..006/026/027/031..037 |
| `33cae11` | AP KAVACH P01: Forensic repairs FX-15..FX-22, TX-07..TX-12, TC-020..024/026/038..044 |
| `ea75cdd` | AP KAVACH P01: Social Media repairs FX-06b, FX-19, FX-23, TX-08/09/12, TC-020..022/026/028..030 |
| `cbe7c1a` | AP KAVACH P01: CI policing suites on deploy/kavach-db; FR-001 test-corrections record |
| (this file) | AP KAVACH P01: evidence and manifest record |

### Release hold C-2 (must also appear in the PR description)

FX-16 (`apps/forensic-api/src/middleware/auth.ts:71-72`) removes the blanket MFA rule on every `POST /api/v1/reports/:id/transition`. Report PUBLISH step-up moves to FR-015 (P05). **forensic-api must not be deployed from this branch until P06 exits** (constraint C-2; risk R-5: until then a forensic SUPERVISOR/ADMINISTRATOR can PUBLISH without step-up). Nothing was deployed or pushed from this session.

## 2. Changed files (by LLD part)

| LLD | Change | Files |
|---|---|---|
| A1 / FX-01 (D-1) | new runner; app source then shared source, key `shared/<file>`, shared = one txn per file, strict; app tolerance only in the prod runner | `packages/api-core/src/migrations/runner.ts`, export in `packages/api-core/src/index.ts` |
| A2 / A3 | wrappers | `apps/{dopams,forensic,social-media}-api/scripts/migrate.ts`, `src/migrate-runner.ts` |
| A4 | `CREATE INDEX IF NOT EXISTS`; prompt seed `WHERE NOT EXISTS` (texts byte-identical) | `packages/api-core/src/migrations/shared/005_idempotency_cache.sql`, `010_nl_assistant.sql` |
| A5 | ship shared migrations in the images | `Dockerfile.{dopams,forensic,social-media}-api` (COPY after the app migrations line) |
| B1 / FX-02 | verbatim from LLD | `apps/dopams-api/migrations/066_schema_drift_repair.sql` |
| B2 / FX-03 | verbatim from LLD | `apps/social-media-api/migrations/068_shared_schema_reconcile.sql` |
| FX-04 / FX-05 / FX-06a | api-core | `routes/task-routes.ts`, `routes/config-routes.ts`, `middleware/role-guard.ts` |
| FX-07 (D-3) | `ajv.customOptions.removeAdditional = false` | `apps/{dopams,forensic,social-media}-api/src/app.ts` |
| FX-08..FX-14, TX-01 seed | DOPAMS | `src/routes/{ecourts,taxonomy,unocross,interrogation,jurisdiction,ocr}.routes.ts`, `src/services/{deduplication,jurisdiction}.ts`, `scripts/seed.ts` |
| FX-15..FX-22 | Forensic | `src/routes/{case,finding,evidence,import,report,search,geofence,alert-rule}.routes.ts`, `src/services/geofence.ts`, `src/middleware/auth.ts`, `src/app.ts` |
| FX-06b, FX-19, FX-23 | Social Media | `src/routes/{case,saved-search,geofence}.routes.ts`, `src/services/geofence.ts` |
| TX-13 / CAV-008 (D-2) | `test.env: { AUTH_DIRECT_LOGIN: "true" }` | `apps/{dopams,forensic,social-media}-api/vitest.config.ts` |
| Part E | 23 test files (TX-01..TX-12) + new TC tests | see `docs/reviews/fr-001-test-corrections-2026-12-02.md` |
| Part F | AC-001-3 record | `docs/reviews/fr-001-test-corrections-2026-12-02.md` |
| Operator decision (CI) | the three postgres:15 per-app jobs replaced by one matrix job on a `deploy/kavach-db` build: migrate ×2 (second must apply nothing), seed ×2, suite, `grep` for DB_READY | `.github/workflows/ci.yml` job `policing-api-tests` |

### Changes beyond the literal FX text (flagged for the reviewer)

1. **FST_ERR_VALIDATION → VALIDATION_ERROR** in the error handlers of the three apps (`apps/*-api/src/app.ts`, setErrorHandler). Not an FX row, but required by the contract `error-taxonomy.yaml` MAP strict_bodies (`mapping: "Fastify FST_ERR_VALIDATION → 400 VALIDATION_ERROR … (OI-10)"`), by LLD §5 (error code `VALIDATION_ERROR` for unknown fields), and by TC-024/TC-028/TC-038. No existing test or UI file referenced `FST_ERR_VALIDATION` (`grep -rn FST_ERR_VALIDATION apps/*/src packages/*/src` → 0 before the change). No baseline failure depended on it.
2. **SM `GET /api/v1/saved-searches/:id` filters `is_active = TRUE`** (`apps/social-media-api/src/routes/saved-search.routes.ts`). FX-23 only renames columns; TC-029 ("DELETE then GET 404") requires the soft-deleted search to be hidden. Update/delete/run already filtered `is_active`.
3. **SM `workflow.test.ts` title** renamed "… returns 400" → "… returns 409" together with the OD-4 assertion change (the LLD renames only the forensic case-close-check title); recorded in the corrections file.

Neither change adds a dependency, an error code, a route or a state-machine change.

## 3. Tests run

All DB runs used throwaway `kavach-db:dev` containers on ports 55490 (dev loop), 55491 (TC-018), 55492 (AT-FR001-04); each was removed afterwards (`docker rm -f`). Each suite run started from a fresh copy of a freshly migrated+seeded DB (`create database x template x_tpl`).

| Command | Result |
|---|---|
| `npm run build:packages && npm --workspace packages/authz run build` | exit 0 |
| `for a in dopams-api forensic-api social-media-api; do (cd apps/$a && npx tsc -p tsconfig.json --noEmit); done` | clean ×3; `npm --workspace packages/api-core run typecheck` clean |
| `cd packages/api-core && npx vitest run` | 3 files, 29 passed (incl. TC-025 `role-guard.test.ts`) |
| baseline before fixes (fresh DB, code at 8074b6c) | dopams 17 failed / 1 failed suite (notes) / 6 skipped; forensic 20 failed / 6 skipped; SM 5 failed / 10 skipped — the residue after api-core + migrations; all remaining rows map to TX/FX entries (§6) |
| dopams `npx vitest run` (fresh DB, final) | **391 passed / 391, 0 failed, 0 skipped** (376 LLD baseline + 15 new) |
| forensic `npx vitest run` (fresh DB, final) | **393 / 393, 0 failed, 0 skipped** (377 + 16 new) |
| social-media `npx vitest run` (fresh DB, final) | **549 / 549, 0 failed, 0 skipped** (542 + 7 new) |
| §3 SQL invariants after the suites | all 0 (custody mismatch, orphan units, dedup null fields, duplicate `_migrations` ×3, forensic CIRCLE w/o center/radius, ACTIVE case w/o owner/type, SM orphan saved_search owner, SM CIRCLE w/o center) |
| TC-018 upgrade path (§5.3; base `6d6e57d` worktree, old runner, then new runner, then prod runner) | dopams: `066` + 4 `shared/` applied; forensic: 4 `shared/`; SM: `068` + 4 `shared/`; prod runner afterwards: `Processed 0 migration(s)` ×3 |
| AT-FR001-04 (pg_dump --schema-only before/after a second migrate) | identical for all three DBs except pg_dump's per-run `\restrict` nonce lines; second migrate `Applied 0 new migration(s)` |
| `grep -rn "\.only(\|it\.skip(\|describe\.skip(\|\.todo(" apps/{dopams,forensic,social-media}-api/src/__tests__` | 0 |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | `PASS — all closure checks hold`, exit 0 |
| `bash docs/spec/ap-kavach/pipeline/checks/p01.sh` | §4 |

## 4. Check script — last output (`bash docs/spec/ap-kavach/pipeline/checks/p01.sh`)

Run at 2026-12-02 13:12 from the repo root at HEAD `cbe7c1a` (logs: `docs/spec/ap-kavach/pipeline/logs/checks/p01-20261202-131237/`, gitignored):

```text
== P01 exit-criteria ==
  ok   packages/api-core/src/migrations/runner.ts
  ok   apps/dopams-api/migrations/066_schema_drift_repair.sql
  ok   apps/social-media-api/migrations/068_shared_schema_reconcile.sql
  ok   apps/forensic-api/src/routes/alert-rule.routes.ts
  ok   exists: docs/reviews/fr-001-test-corrections-*.md
  ok   P01-X1 fr001-verify.sh (fresh PG16, migrate x2, seed x2, invariants, suites 0 failed/0 skipped)
  ok   P01-X1 last line reports 0 failed
  ok   P01-X2 baseline regression (test:dopams, test:forensic, test:social-media)
  ok   P01-X3 data-model/verify.sh run 1 (0 failed)
  ok   P01-X3 data-model/verify.sh run 2 (0 failed)
  ok   P01-X4 contracts/validate.py
  ok   P01-X5 test files deleted vs main under apps/*/src/__tests__ (0)
  HUMAN Q-1 UI smoke pass of dopams-ui, forensic-ui, social-media-ui create/edit forms under strict AJV
  HUMAN Q-2 the 5 oracle corrections are exactly those recorded; every failure maps to an FR-001 §3 FX/TX entry
  HUMAN C-2 release hold recorded in the PR description: forensic-api not deployed from this branch until P06 exits
== GREEN — P01 exit-criteria met ==
exit 0
```

### Exit criteria → evidence

| Criterion | Command | Evidence |
|---|---|---|
| preflight | files_expected | 5× `ok` above (runner.ts, 066, 068, alert-rule.routes.ts, corrections record) |
| P01-X1 | `ROOT=$PWD bash docs/spec/ap-kavach/pipeline/checks/lib/fr001-verify.sh` | `P01-X1.log` last line `RESULT: 46 passed, 0 failed`; includes `PASS migrate #2 no-op` ×3, `PASS TC-010` … `PASS TC-014b`, `PASS DB_READY dopams/forensic/social_media`, `PASS dopams-api: 0 failed tests, 0 failed suites (391/391 passed)`, `PASS forensic-api: … (393/393 passed)`, `PASS social-media-api: … (549/549 passed)`, `0 skipped` ×3, `PASS Dockerfiles ship shared migrations` |
| P01-X2 | `npm run test:dopams && npm run test:forensic && npm run test:social-media` | exit 0 (`ok P01-X2`). **Caveat (§8):** in the check's environment the three suites logged `database not available: DB-backed tests will skip`. The same command with `DOPAMS_/FORENSIC_/SM_DATABASE_URL` pointed at a freshly migrated+seeded kavach-db (port 55493, removed afterwards): exit 0, `database ready: DB-backed tests will run` ×3, `Tests 391 passed (391)`, `393 passed (393)`, `549 passed (549)` |
| P01-X3 | `bash docs/spec/ap-kavach/data-model/verify.sh` ×2 | `ok … run 1 (0 failed)`, `ok … run 2 (0 failed)`; `P01-X3.log` last line `RESULT: 233 passed, 0 failed` |
| P01-X4 | `python3 docs/spec/ap-kavach/contracts/validate.py` | `ok P01-X4`; standalone run: `PASS — all closure checks hold`, exit 0 |
| P01-X5 | corrections record + `git diff --diff-filter=D --name-only main -- 'apps/*/src/__tests__'` | record `docs/reviews/fr-001-test-corrections-2026-12-02.md`; 0 deleted (also 0 per app with explicit paths, and 0 vs base `6d6e57d` over `apps/`) |
| HUMAN Q-1 | UI smoke pass | pending (operator) |
| HUMAN Q-2 | oracle corrections | exactly OD-1..OD-4 over the five ORACLE rows D02, D18, F12, F13, S08 (+F16, M04 under OD-4); see the corrections record and §6 |
| HUMAN C-2 | release hold | recorded in §1 of this file; to be copied into the PR description |

## 5. Traceability (TC / acceptance → test file:line)

| ID | Where |
|---|---|
| TC-001..TC-006 | `apps/dopams-api/src/__tests__/migration-runner.test.ts:71,83,97,110,121,134` |
| TC-010..TC-014b, TC-015..TC-017 | `docs/spec/ap-kavach/pipeline/checks/lib/fr001-verify.sh` sections 1–2 (verbatim LLD tests §5.2) |
| TC-018 | §5.3 runbook, output in §3 |
| TC-020..TC-022 | `apps/forensic-api/src/__tests__/geofence-mapper.unit.test.ts:6,13,19`; `apps/social-media-api/src/__tests__/geofence-mapper.unit.test.ts:6,13,19` |
| TC-023, TC-024 | `apps/forensic-api/src/__tests__/geofence.test.ts:254,266` |
| TC-025 | `packages/api-core/src/__tests__/role-guard.test.ts` |
| TC-026 | `apps/dopams-api/src/__tests__/config-governance.test.ts:88`; `apps/forensic-api/src/__tests__/config.test.ts:154`; `apps/social-media-api/src/__tests__/config.test.ts:69` |
| TC-027 | `apps/dopams-api/src/__tests__/task.test.ts:70` |
| TC-028, TC-029 | `apps/social-media-api/src/__tests__/saved-search.test.ts:54,64` |
| TC-030 | `apps/social-media-api/src/__tests__/case-timeline.test.ts:171` |
| TC-031 | `apps/dopams-api/src/__tests__/dedup.test.ts:58` |
| TC-032 | `apps/dopams-api/src/__tests__/ecourts.test.ts:73` |
| TC-033 | `apps/dopams-api/src/__tests__/interrogation.test.ts:105` |
| TC-034 | `apps/dopams-api/src/__tests__/jurisdiction.test.ts:69` |
| TC-035 | `apps/dopams-api/src/__tests__/unocross-drafts.test.ts:156` |
| TC-036 | `apps/dopams-api/src/__tests__/ocr-threshold.test.ts:49` |
| TC-037 | `apps/dopams-api/src/__tests__/evidence-coc.test.ts:116` |
| TC-038 | `apps/forensic-api/src/__tests__/alert-lifecycle.test.ts:64` |
| TC-039 | `apps/forensic-api/src/__tests__/report-publish-validation.test.ts:105` |
| TC-040, 040b, 040c, 040d | `apps/forensic-api/src/__tests__/report-approval.test.ts:98,109,119,128` |
| TC-041, TC-044 | `apps/forensic-api/src/__tests__/crud.test.ts:276,282` |
| TC-042 | `apps/forensic-api/src/__tests__/gallery-view.test.ts:151` |
| TC-043 | `apps/forensic-api/src/__tests__/finding.test.ts:163` |
| TC-050 | `apps/{dopams,forensic,social-media}-api/vitest.config.ts` (`env: { AUTH_DIRECT_LOGIN: "true" }`), static guard in `fr001-verify.sh` §4 |
| TC-051..TC-053 | owned by FR-015 (P05) — not in this phase |
| AT-FR001-01 | `fr001-verify.sh` §1 (migrate #1, seed, 4 shared recorded, shared tables present) |
| AT-FR001-02 | TC-018 run (§3) |
| AT-FR001-03 | `fr001-verify.sh` §3 + §3 table (0 failed; executed ≥ baseline 376/377/542). Its third bullet (AT-FR015-13/15) belongs to P05 |
| AT-FR001-04 | §3 (pg_dump compare) + `fr001-verify.sh` "migrate #2 no-op" |
| AT-FR001-05 | `docs/reviews/fr-001-test-corrections-2026-12-02.md`; P01-X5; `.only/.skip/.todo` grep = 0 |
| TH-DB-READY | `DB_READY` asserted by `fr001-verify.sh` and by the CI job `policing-api-tests` (`grep -q "database ready"`) |
| TS-FR001-INT-01 | P01-X2 (see §8 for the environment caveat) |

## 6. Failure mapping (62 + hidden → FX/TX)

Every row of LLD §3.1/3.2/3.3/3.4 was reproduced or confirmed fixed by its FX/TX:
- After the shared layer (runner + shared files + 066/068 + api-core FX-04/05/06a + FX-07), the remaining DOPAMS failures were exactly D01, D02, D06–D12, D17, D18, D27, D28–D32, DS1 (TEST/ORACLE rows), and the IMPL rows D13–D16, D19–D26 were already green with FX-08..FX-14.
- Forensic residue before Part D: F01/F02 (FX-20), F04/F20/F21/F22 (FX-15), F05 (FX-17), F06–F08/F10 (FX-18), F09 (FX-19), F11 (TX-09), F12/F13 (TX-07, OD-3), F14–F18 (FX-16; F16 also TX-08/OD-4), U01 (FX-21; was skipped via the collection-time skip, TX-12). F03 and F19 were fixed by FX-05/FX-04.
- Social Media residue: S01 (TX-09), S02 (FX-06b), S05/S06 (FX-23), S08 (TX-08, OD-4), plus 10 collection-time skips (TX-12); S03/S07 fixed by FX-05/FX-04, S04 by FX-19.
- Hidden M01–M07: green after FX-02, TX-01, FX-14, TX-08, FX-22/TX-10, TX-11/FX-22.
- **No failure surfaced that maps to no FX/TX entry.** The two items in §2 "beyond the literal FX text" were needed only by *new* spec tests (TC-024/028/038, TC-029), not by any baseline failure.

## 7. Remaining risks

- **R-1 strict AJV**: UI callers that send undeclared fields now get 400. The suites cover only API callers. Mitigation is the operator UI smoke pass (Q-1) — **pending**.
- **R-5 / C-2**: forensic PUBLISH has no step-up until FR-015 (P05); forensic-api release hold until P06.
- **R-3**: on existing production DBs, `066`/`068` run under the legacy tolerant mode; shared files run strict and stop boot on failure (by design, D-1).
- **CI job not executed**: `.github/workflows/ci.yml` `policing-api-tests` was written and YAML-parsed but has not run on GitHub (never pushed, by constraint). Its steps mirror commands that ran locally.
- **Test DB writes**: TC-040b/c fixtures insert a `PLATFORM_ADMINISTRATOR` role row and extra users into the forensic test DB (throwaway; seed DBs are rebuilt per run).
- L-01..L-14 of LLD §6 remain open follow-ups (L-14 is now addressed by the CI job).

## 8. Verification gaps

- **P01-X2 environment**: `npm run test:dopams && npm run test:forensic && npm run test:social-media` with no `*_DATABASE_URL` set in this workstation's environment reaches no seeded database (the app default `postgres://puda:puda@localhost:5432/<db>` is not a policing DB here): it exits 0 with `[test-global-setup] database not available: DB-backed tests will skip` (dopams: 112 passed / 279 skipped). The check's `baseline_regression` tests exit code only, so X2 can be GREEN without DB_READY. DB_READY=true with 0 skipped is asserted by P01-X1 (`fr001-verify.sh`, per DB) and by the CI job; a run of the X2 command with the prefixed URLs pointed at a migrated+seeded kavach-db is recorded in §4 (exit 0, DB_READY true ×3, 391/393/549 passed). The conductor should run X2 with `DOPAMS_DATABASE_URL`/`FORENSIC_DATABASE_URL`/`SM_DATABASE_URL` set if it wants X2 itself to prove DB_READY.
- `npm ci` (first verification command) was not re-run; the existing install was used (`npm run build:packages` and typechecks ran).
- UI smoke pass (Q-1) not performed (operator input).
- TC-051..TC-053 and AT-FR001-03's AT-FR015-13/15 bullet are P05 scope.

## 9. Operator inputs

| Input | Phase stage | Available? |
|---|---|---|
| before_start | — | none required |
| **before_exit: UI smoke pass sign-off of dopams-ui, forensic-ui, social-media-ui create/edit forms under strict AJV (Q-1)** | before exit | **No — pending.** Expected for this session; the gate is `human`. |
| release: accept release hold C-2 for forensic-api | release | operator item, not attempted |
