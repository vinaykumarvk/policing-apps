# AP KAVACH P07 — AP hierarchy, postings and jurisdiction scoping (FR-008): evidence

*Executor run 2026-12-02/03 · branch `ap-kavach-p07` (worktree), base `feat/ap-kavach-p01` @ `78e53c8` · gate: **human** ·
status: **check GREEN** (2026-12-03 00:31; escalation resolved by the conductor, §0) · operator O-3 mapping review **pending***

## 0. Round 2 (conductor findings, 2026-12-03)
- Escalation resolved on the integration branch: verify.sh probe uses non-colliding codes (ae014f0); test-env.sh exports
  `P07_PROBE_*` = the app DB URLs (521c2f4); merged into `ap-kavach-p07` (3d9ea42).
- Defect fixed (`55c6c1e`): on a fresh install (migrate → seed) the AP demo units were created after the migrate-time backfill, so their
  `hierarchy_path` stayed NULL. Each `apps/{dopams,forensic,social-media}-api/scripts/seed.ts` now calls `applyHierarchyBackfill`
  after inserting units (idempotent, `hierarchy_path` only). Test: `packages/api-core/src/__tests__/fr008-scope-suite.ts:157`
  (migrate-once/seed-once DB: every mapped unit carries exactly its node path; the test does not re-run the backfill).
- Run exactly as instructed, no manual extra migrate: `eval "$(bash …/test-env.sh up)"` → `bash …/p07.sh` → `test-env.sh down`
  (no kv-env-*/kv-verify-* running before). Result **exit 0, GREEN** — log `docs/spec/ap-kavach/pipeline/logs/checks/p07-20261203-003152/`:
  X2 `Tests 9 passed (9)` ×3; X5 `RESULT: 233 passed, 0 failed`, dopams 420/420, forensic 422/422, social-media 578/578, DB-backed ×3.
- One intermediate run (p07-20261203-002926) failed X5 on forensic `crud.test.ts:293` TC-044 (idempotent replay header missing);
  passed on the immediate re-run. Pre-existing race: `packages/api-core/src/middleware/idempotency.ts:71` writes the cache in an
  `onResponse` hook, which `app.inject` does not await. Not touched by P07; recorded as a flake risk.
- Note: seeds can run on demo deployments, so a demo seed now also writes `hierarchy_path` for the mapped AP demo units (conductor
  decision); the O-3 review of the map still applies before that.

## 0b. Round 3 — merge of P06 (report-publish step-up, 510dab0) into `ap-kavach-p07` (2026-12-03)
- Merge `843d490`; conflicts resolved keeping both features (P06 evidence `docs/reviews/ap-kavach-P06-evidence.md` read first):
  `platform-api/src/auth/gateway.ts` imports (P06 `isStepUpLaunch` + reverify kept; P07 hierarchy/posting/scope routes kept);
  `forensic-api/src/routes/report.routes.ts` imports (`sendApiError` for the publish step-up + P07 `dataScope/scopeSlot`);
  `forensic-ui/src/useAuth.ts`: one return-route restore under `forensic_return_route` (shared by the P06 step-up round trip and the
  P07 silent re-launch; P06's replaceState + popstate flow kept; the D-10 scheduler kept); platform-web `locales/{en,te}.ts`: both key
  sets, `common.network_error`/`common.cancel` keep the P06 text; `styles.css`: P07 posting-editor and P06 reverify-dialog sections
  appended whole (no rule split); `manifest.json`: P06 and P07 phase records both kept.
- `7a46adf`: the root `playwright.config.ts` (added by P07 for P07-X4) also matches the self-contained P06 step-up spec, so P06-X3
  (`npx playwright test e2e/tests --grep 'step-up'`) still finds its 5 tests from the repo root.
- Checks, each on its own fresh `test-env.sh up`/`down` (no kv-env-*/kv-verify-* running before; this run's kv-env volumes removed):
  `p07.sh` **exit 0 GREEN** (`logs/checks/p07-20261203-004053`: verify.sh 233/0; dopams 420, forensic 435, social-media 578);
  `p06.sh` **exit 0 GREEN** (`logs/checks/p06-20261203-004319`: X1-X5, V, UI ok; step-up e2e 5 passed; baseline 420/435/578 DB_READY).

## 1. Phase-executor block

```text
objective: AP hierarchy master + postings in platform-api (005/006, seed from ap-hierarchy.json only, posting/scope routes,
  PostingEditor), additive authz scope widening, path scoping of the dopams/forensic/social-media APIs via resolveDataScope,
  organization_unit.hierarchy_path backfill from deploy/hierarchy/org-unit-map.csv (throwaway DBs only).
changed_files: §3 (commits §2)
tests_run:
  - npm --workspace packages/authz run test                                          -> 73/73 (6 files)
  - npm --workspace apps/platform-api run test -- hierarchy postings registry         -> 51/51 (4 files), DB ready
  - npm --workspace apps/platform-api run test                                        -> 143/143 (19 files; P05 baseline 98)
  - npm --workspace packages/api-core run test                                        -> 126/126
  - npm run test:{dopams,forensic,social-media} -- scope                              -> 8/8 each, DB_READY
  - npm run test:dopams && … forensic && … social-media (fresh kv-env)                -> 419/419, 421/421, 577/577, DB_READY x3
  - npx playwright test e2e/tests/platform-posting-editor.spec.ts                     -> 42 passed, 2 skipped (TC-UI-007 is 360-only)
  - PLATFORM_PREVIEW_PORT=56776 npx playwright test --config=e2e/playwright.platform.config.ts -> 45/45 (fork run)
  - npm --workspace apps/platform-web run test                                        -> 19/19; dopams/forensic/social-media-ui relaunch tests 8/8 each
  - python3 docs/spec/ap-kavach/contracts/validate.py && node scripts/check-locales.mjs && node scripts/check-i18n-usage.mjs -> PASS / 0 / 0
  - bash docs/spec/ap-kavach/data-model/verify.sh                                     -> 232 passed, 1 failed (oracle collision, §6)
  - bash docs/spec/ap-kavach/pipeline/checks/p07.sh                                   -> RED only on P07-X5 (§5)
results: round 2 — all criteria GREEN (p07.sh exit 0, §0); round 1 P07-X5 RED on a verify.sh probe (fixed upstream, ae014f0)
traceability_updates: §8 (docs/spec/traceability.json not present; mapping kept here)
remaining_risks: §9
verification_gaps: §10
```

## 2. Commits (this phase)

| SHA | Subject |
|---|---|
| `5c44a10` | authz scope widening (paths, postings, D-11), scope.ts + ap-roles, api-core resolveDataScope and hierarchy backfill |
| `f54653c` | platform-api hierarchy + postings (migrations 005/006, seed, registry sync, posting/scope routes, claims j/postings) |
| `cdf5441` | platform test DB setup reads no environment variables (env-contract closure) |
| `1c537a2` | platform-web PostingEditor, HierarchyNodePicker, PostingList and AP branding (SCR-013, D-13) |
| `befec10` | domain APIs path-scoped via resolveDataScope, org_unit hierarchy_path migrations, backfill + org-unit map |
| `0604b29` | silent re-launch at exp-60s and return-route restore in dopams/forensic/social-media UIs (D-10) |
| `84fae23` | platform test DB teardown removes the container's anonymous volume |
| `1cf951e` | FR-008 scope suite fails (never passes vacuously) without a database |
| `90a6f0f` | evidence, escalation, manifest record |
| `3d9ea42` | merge integration branch (conductor: verify.sh probe fix ae014f0, test-env P07 probe exports 521c2f4) |
| `55c6c1e` | seed applies hierarchy backfill |
| `2323db0` | evidence + manifest round 2 |
| `843d490` | merge feat/ap-kavach-p01 (P06 step-up) |
| `7a46adf` | root playwright config also runs the P06 step-up spec |
| (this commit) | evidence + manifest round 3 |

## 3. Changed files → LLD (docs/spec/ap-kavach/lld/FR-008.md)

| Files | LLD |
|---|---|
| `packages/authz/src/{claims,entitlements,index,delegation}.ts`, NEW `scope.ts`, `ap-roles.ts` | §8, D-5, D-6, D-11 (scope enum additive; `paths` optional; `ScopeError` carries `statusCode 403`) |
| `packages/api-core/src/auth/data-scope.ts` (NEW), `migrations/hierarchy-backfill.ts` (NEW), `index.ts` | §9.2 (D-8, D-9), §10.2 |
| `apps/platform-api/src/migrations/005_hierarchy_postings.sql`, `006_hierarchy_parent_level.sql` | §3 (byte copies of schema-amendments.sql l.3-61 / l.63-82, TC-010) |
| `apps/platform-api/src/seed/{hierarchy-seed,app-registry-sync}.ts`, `seed/ap-statewide-units.json`, `migrate-runner.ts` (`runPlatformMigrations`) | §4, §6.4, D-1, D-12 |
| `apps/platform-api/src/auth/{posting-store,pg-posting-store,hierarchy-routes,posting-routes,scope-routes,ap-roles}.ts` | §7.2-7.7, D-2, D-3, D-4; DELETE = API-PLAT-011 (contract-active T-UP-06) |
| `apps/platform-api/src/auth/{identity,gateway,gateway-env,admin-routes,role-templates,pg-evidence-store}.ts`, `app-registry.ts`, `routes/platform.routes.ts`, `server.ts` | §5.2, §5.3, §7.1, §14; `/me` additionally returns `jurisdiction{scope,paths}` + `postings` (TC-047) |
| `Dockerfile.platform-api` (COPY ap-hierarchy.json + ap-statewide-units.json into `dist/apps/platform-api/seed/`) | §2 Image |
| `apps/platform-api/src/test-global-setup.ts`, `vitest.config.ts`, `tsconfig.json`; tests `__tests__/{fr008-helpers,hierarchy,postings,registry-sync}.test.ts` | TH-DB-READY Setup |
| `apps/{dopams,forensic,social-media}-api/migrations/{067,049,069}_org_unit_hierarchy_path.sql` | §10.1 |
| `apps/{dopams,forensic,social-media}-api/src/scope-filter.ts` (NEW) + `src/routes/*.ts`, `src/services/*.ts` | §9.3 (disposition list §3a) |
| `apps/{dopams,forensic,social-media}-api/scripts/{migrate,seed}.ts` | §10.2 (backfill only in the dev/test runner; deployed `src/migrate-runner.ts` untouched) |
| `apps/{dopams,forensic,social-media}-ui/src/{useAuth,relaunch}.ts`, `package.json` (`test`) | §9.4, D-10 |
| `apps/platform-web/src/{App,platform-api,posting-logic}.tsx/ts`, `components/{PostingEditor,PostingList,HierarchyNodePicker,UsersPanel,GovBranding,LoginScreen}.tsx`, `locales/{en,te}.ts`, `styles.css`, `index.html` | §11, D-13 |
| `playwright.config.ts` (root; matches only the posting-editor spec), `e2e/tests/platform-posting-{editor.spec,fixtures}.ts` | TS-FR008-E2E-01 |
| `deploy/hierarchy/org-unit-map.csv` | §10.2 (O-3 pending) |

### 3a. `unitId` sites (§9.3 disposition)
Path mode added, legacy predicate kept: dopams alert (list, facets, :id, queue), case (list, facets, :id), lead, subject, watchlist list,
dashboard, early-warning trends, geofence list; forensic case (list, facets, :id), evidence :87 :194, report (via forensic_case),
search gallery, dashboard stats/CSV, geofence list; social-media alert (list, facets, queue, **:id newly scoped**), case
(list, facets, :id, assignable-officers), evidence :79 :109 :288 :483, report list, platform-cooperation list, dashboard, geofence,
nl-query. Social-media "unit_id IS NULL visible to all" removed in path mode (D-9). dopams `POST monthly-report` with an out-of-scope
unit → 403 `OUT_OF_SCOPE` (refused, not widened). Unchanged: creates that stamp `unit_id`, response fields, unit-agnostic helpers.

### 3b. Requirement-driven test changes (no test weakened, skipped or deleted)
- `packages/authz/src/__tests__/pilot-personas.test.ts:182` — expected evidence-id list now the exact six ids in
  `fixtures/platform/evidence.json` (KL/TG entries added by 3fba837); pre-existing failure that blocked P07-X1; still strict equality.
- `e2e/tests/platform-language.spec.ts:61` — expected Telugu document title follows `shell.title` (D-13 branding, LLD §11.4); exact match.

## 4. Exit criteria → command output

Final log dir: `docs/spec/ap-kavach/pipeline/logs/checks/p07-20261203-001247/` (gitignored).

| ID | Result |
|---|---|
| P07-X1 | ok — authz 73/73; `P07-X1.log`: `Test Files 4 passed (4) / Tests 51 passed (51)` |
| P07-X2 | ok — `P07-X2.log`: `Tests 8 passed (8)` ×3 (DB_READY guard test included) |
| P07-X3 | ok — `P07-X3.log`: 6× `ok … (0)`, `GREEN — P07-X3 backfill probe` |
| P07-X4 | ok — `P07-X4.log`: `42 passed`, `2 skipped` (TC-UI-007 phone-only on the 1280 project) |
| P07-X5 | **RED** — `P07-X5.log:176` one verify.sh probe (escalated). Baseline suites run separately on a fresh env: 419/419, 421/421, 577/577, "DB-backed tests will run" ×3 |
| P07-V | ok — validate.py PASS; check-locales 0 errors; check-i18n-usage 19 files 0 findings |
| P07-UI | ok — 0 px breakpoints, 0 `100vh` in apps/platform-web/src; citizen `<Field label={t(` = 0 |

**Environment / sequence (throwaway only).** `docker ps` showed no `kv-env-*`/`kv-verify-*` before each run; then
`eval "$(KV_ENV_APP_PORT=56761 KV_ENV_PROBE_PORT=56762 bash …/test-env.sh up)"`; then each app's `scripts/migrate.ts` once more
against `$DOPAMS_DATABASE_URL`/`$FORENSIC_DATABASE_URL`/`$SM_DATABASE_URL` (test-env seeds AFTER migrate, so the backfill must run
again: `[BACKFILL] dopams: 6 updated …` ×3); `P07_PROBE_{DOPAMS,FORENSIC,SM}_URL` = those app DB URLs; `CHECK_FULL=1 bash …/p07.sh`;
`test-env.sh down`. Platform tests use their own container `p07-platform-api-test` (127.0.0.1:56750); fork runs used `p07-fa-*`
(56771). All passwords generated per run; no secret written.

## 5. Last output of `bash docs/spec/ap-kavach/pipeline/checks/p07.sh` (2026-12-03 00:12, exit 1)

```text
== P07 exit-criteria ==
  ok   apps/platform-api/src/migrations/005_hierarchy_postings.sql
  ok   apps/platform-api/src/migrations/006_hierarchy_parent_level.sql
  ok   packages/authz/src/scope.ts
  ok   packages/api-core/src/auth/data-scope.ts
  ok   deploy/hierarchy/org-unit-map.csv
  ok   apps/dopams-api/migrations/067_org_unit_hierarchy_path.sql
  ok   apps/forensic-api/migrations/049_org_unit_hierarchy_path.sql
  ok   apps/social-media-api/migrations/069_org_unit_hierarchy_path.sql
  ok   apps/platform-web/src/components/PostingEditor.tsx
  ok   e2e/tests/platform-posting-editor.spec.ts
  ok   P07-X1 authz + platform-api hierarchy/postings/registry
  ok   P07-X2 scope suites (3 APIs)
  ok   P07-X3 every mapped org unit backfilled
  ok   P07-X4 playwright platform-posting-editor
  RED  P07-X5 verify.sh + baseline regression (exit non-zero; log: docs/spec/ap-kavach/pipeline/logs/checks/p07-20261203-001247/P07-X5.log)
         | RESULT: 232 passed, 1 failed
  ok   P07-V contracts + locales
  ok   dir apps/platform-web/src
  ok   P07-UI no px media-query breakpoints in apps/platform-web/src (0)
  ok   P07-UI no 100vh in apps/platform-web/src (0)
  ok   P07-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN before start (operator): review deploy/hierarchy/org-unit-map.csv (FR-008 O-3) — approve this gate only if it was reviewed
  HUMAN security-review: posting writes admin-only + audited; out-of-scope filters refused; NULL units = state node
  HUMAN release: AP emblem + licence (O-4); Telugu review of unit names/role labels (O-2); future postings (O-1)
== RED — P07 not complete ==
```

## 6. Escalation
`verify.sh:344` inserts a setup row with `code = 'AP'`, which collides with the STATE node the LLD-mandated seed (§4, run by the
migrate-runner that verify.sh:29 executes) already holds → unique violation instead of `HIERARCHY_PATH_INVALID`. Amendment requested
in `docs/reviews/P07-escalation.md`; verify.sh not edited.

## 7. Operator review item O-3 — `deploy/hierarchy/org-unit-map.csv`
18 rows (6 per app), header `app,unit_key,node_code`. No seed contained an AP unit before P07, so six AP **demo** units were added to each
app's `scripts/seed.ts` (AT-FR008-09 precondition) and mapped:

| unit (dopams/forensic `code`; social-media uuid `5a7e0000-0000-4000-8000-0000<node>`) | node | path |
|---|---|---|
| AP-GNT-DIST | 2814 | ap.rng_guntur.dst_2814 |
| AP-GNT-PS01 | 28140001 | …dst_2814.sdv_281401.cir_28140101.ps_28140001 |
| AP-GNT-PS05 | 28140005 | …dst_2814.sdv_281401.cir_28140102.ps_28140005 |
| AP-GNT-PS02 | 28140002 | …dst_2814.sdv_281402.cir_28140201.ps_28140002 |
| AP-PLN-PS01 | 28150001 | ap.rng_guntur.dst_2815.…ps_28150001 |
| AP-KRS-PS01 | 28120001 | ap.rng_eluru.dst_2812.…ps_28120001 |

Left unmapped (treated as state node `ap`, D-9): dopams/forensic HQ, DIST-1, DIST-2; all social-media non-AP units (HQ, District 1/2,
TGCSB HQ + 8 Telangana cyber cells). The backfill is in each app's dev/test `scripts/migrate.ts` only; it ran ONLY on throwaway
`kv-env-*` / `p07-*` containers. Running it on any deployed DB remains an operator data-repair action after this review.

## 8. Traceability (TC / acceptance → test file:line)

| Case | Test |
|---|---|
| TC-001..006, 008, 009 | `packages/authz/src/__tests__/scope.test.ts:33,52,71,100,110,157,183,193` |
| TC-007 | existing `packages/authz/src/__tests__/entitlements.test.ts` (unmodified, 73/73) |
| TC-010..017 (AT-FR008-01, -02) | `apps/platform-api/src/__tests__/hierarchy.test.ts:35,46,81,94,110,132,171,175` |
| TC-018, TC-019 | `apps/platform-api/src/__tests__/registry-sync.test.ts:33,70` (kavach row → P09, §10) |
| TC-020..024 (AT-FR008-E01 server) | `hierarchy.test.ts:186,206,218,224,236`; SQL invariants `:245`, `postings.test.ts:425` |
| TC-025, 027 (AT-FR008-15) | `apps/platform-api/src/__tests__/postings.test.ts:45,92` |
| TC-026, 028..033 (AT-FR008-E02 server) | `postings.test.ts:85,108,119,126,137,157` |
| TC-034, 035 (AT-FR008-14, -13) | `postings.test.ts:164` |
| TC-036..046 | `postings.test.ts:191,205,222,235,243,254,263,294,303`; API-PLAT-011 cancel `:273` |
| TC-047, 048 (AT-FR008-04) | `postings.test.ts:322` |
| TC-049 (AT-FR008-11) | `postings.test.ts:360` |
| TC-050 (AT-FR008-03) | `postings.test.ts:373` (compared against auth-matrix RLR-POSTING) |
| TC-055; TC-063 platform side (AT-FR008-12) | `postings.test.ts:402,413` |
| TC-056 (AT-FR008-09), 057, 058, 059/061, 063, 064, 065 | `packages/api-core/src/__tests__/fr008-scope-suite.ts:157,166,177,186,199,240,270` via `apps/{dopams,forensic,social-media}-api/src/__tests__/hierarchy-scope.test.ts` |
| TC-066, TC-067 | `apps/{dopams,forensic,social-media}-ui/src/__tests__/relaunch.test.ts:83,141` |
| TC-UI-001..010, 012 (AT-FR008-E01/E02/13/14 UI) | `e2e/tests/platform-posting-editor.spec.ts:70,89,113,126,150,169,189,225,241,288,307` |
| deferred to P09 | TC-051..054, 060, 062, TC-UI-011 (kavach) |

## 9. Remaining risks
- **nl-query / search not hierarchy-scoped:** dopams and forensic `nl-query` and forensic `/api/v1/search` never had a unit filter (legacy
  either); the dopams NL path runs LLM-generated SQL. social-media early-warning shared trends are not path-scoped. AP users can read
  outside their subtree there → security-review item (not in the §9.3 site list).
- **Audit detail storage:** `platform.authorization_decision_evidence` has no detail column; `pg-evidence-store` now persists the admin
  action detail inside the `resource` JSON (before P07 it was dropped). A DDL amendment for a dedicated column is recommended.
- **ap_officer entitlements** are literally §5.2 (knowledge + kavach): users created from it cannot launch dopams/forensic/social-media
  until given those entitlements (TC-055 adds dopams explicitly). Likely LLD gap.
- TC-020 wording ("Guntur district first") vs §7.2 order (`nlevel`, then name): the Guntur RANGE precedes the district; the test asserts
  nlevel order and Guntur as first DISTRICT.
- Platform-web still bundles the Kerala officials' photos (`officials.ts` imported, not rendered) until O-4.
- Docker VM: ~41 GB orphaned anonymous volumes; verify/test-env fail with "No space left on device" when full (escalation note).

## 10. Verification gaps
- TC-018 kavach row: the kavach registry entry is P09 (files_expected.deferred); TC-018 here asserts the D-12 mirror for every code entry.
- TC-066/067 run in node with an injected browser environment (jsdom not in the dependency register), same constraint as P05 TC-025.
- PostingEditor exercised only against the in-browser mock; real-API round trip not browser-tested.
- `platform-app-registry` / `platform-pilot-flow` specs need the dev stack on 5176 (not run).
- Telugu strings (unit names, role labels, posting keys) are drafts (O-2). AP emblem: monogram until O-4. O-1: no cancel action in UI.
