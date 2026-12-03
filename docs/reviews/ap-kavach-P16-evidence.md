# AP KAVACH P16 — Crime map, alert rules/alerts and role dashboards (FR-011): phase-executor evidence

Branch `ap-kavach-p16` (sandbox, not pushed), based on `feat/ap-kavach-p01` (includes `a207357`). Date 2026-12-03.
Executor: phase-executor (Claude Opus 5.5); UI half built by a forked sub-executor in the same worktree, reviewed and committed here.
Check: `bash docs/spec/ap-kavach/pipeline/checks/p16.sh` → §4.

## 1. Phase-executor block

```text
objective: FR-011 — migration 011, map / alert-rule / alert / analytics-read / dashboard / config routes, alert evaluation
  (consumer hook + sweep) and worker jobs, FR-009 consumer delta (D-1 facts), hierarchy reference loader, offline PMTiles
  basemap, kavach-ui CrimeMap / AlertRules / Alerts / RoleDashboard (SCR-005..008) within NFR-3.
changed_files: §2
tests_run: §3
results: §4 (P16-X1..X5, P16-V, P16-UI)
traceability_updates: §6 (docs/spec/traceability.json absent — table here)
remaining_risks: §8
verification_gaps: §9
```

### Commits of this phase

| SHA | Subject |
|---|---|
| `bb4c80d` | dependencies — maplibre-gl, pmtiles, recharts, h3-js, autocannon (dev) |
| `a7a4429` | kavach-api FR-011 (migration 011, routes, alerts, jobs, consumer delta, suites) |
| `54d446a` | kavach-ui SCR-005..008 + TS-FR011-E2E-01 |
| `61c2983` | security-review fixes S1–S4, state/range layer query, load-suite head list |
| (this) | evidence, escalation record, manifest phase record |

## 2. Changed files → spec

| Spec | Files |
|---|---|
| §3.2, A-7 | `apps/kavach-api/migrations/011_map_dashboards_fr011.sql` (verbatim LLD DDL; no-op over 001); `migrate.test.ts` order + count 12 |
| §3.3, D-4 | `apps/kavach-api/scripts/load-hierarchy-ref.ts`, `src/geo/area.ts` (`loadHierarchyRef`, levelOf, containingDistrict by level, boundary SQL, bbox) |
| §4 | `src/geo/{time,crime-heads,cursor}.ts`, `src/routes/fr011-common.ts` (role guard as preValidation, error mapping, MV provenance, `mvQuery` = unpopulated MV → empty) |
| §5, D-5, D-6, D-16 | `src/routes/map.routes.ts`, `src/map/stored-layers.ts` |
| §6, D-12..D-14, CAV-002 | `src/dashboards/{kpi-sets,kpis}.ts`, `src/routes/dashboards.routes.ts` |
| §7, D-3, Q-006 | `src/dashboards/trends.ts`, `src/routes/analytics-read.routes.ts` |
| §8, A-1, Q-008 | `src/routes/kavach-config.routes.ts` |
| §9, D-7..D-11 | `src/alerts/{evaluate,rule-hook,rule-sweep-job,anomaly-alerts-job,auto-close-job}.ts`, `src/routes/{alert-rules,alerts}.routes.ts`, `src/worker/jobs.ts`, `src/worker.ts` (default `alertRuleHook`, ALERT_AUTO_CLOSE_DAYS FATAL check) |
| A-10, D-1 | `src/events/{alert-hook,enrich,fir-consumer}.ts` |
| app wiring | `src/app.ts` (FR-011 seams `fr011.{analytics,crimeHeadSource,consumerLag}`) |
| tests | `src/__tests__/{map,alerts,alert-rules,dashboards,trends,kpi-views,alerts.state-machines}.test.ts`, `fixtures/{fr011,invariants}.ts`, `load/dashboards.load.test.ts`, `vitest.load.config.ts`, `package.json` `test:load`; additive rows in `authz-matrix.test.ts`, `signoff-audit.test.ts` |
| §10 UI | `apps/kavach-ui/src/{api/*,components/map/*,components/fr011/*,views/{CrimeMap,AlertRules,Alerts,RoleDashboard}.tsx,styles/{fr011,map,alerts,dashboard}.css}`, `App.tsx`, `routes.tsx` (hash query strings), `locales/{en,te}.ts`, `design-system.css`, `nginx.conf`, `public/basemap/README.md` |
| E2E | `e2e/tests/kavach/{crime-map,alert-rules,alerts,role-dashboard}.spec.ts`; additive `kavach-fixtures.ts`, `kavach-a11y-smoke.spec.ts` |

### Interpretations / deviations (no oracle edited)
1. **Contract over LLD** where they differ: hierarchy-nodes `limit` 1..200 default 50 and analyst allowed (AUTH-KAV-CFG-003); grid-counts MVT accepts explicit `z/x/y` (contract already carries A-4).
2. **No boundary dataset loaded** (operator item AMB-28): a district batch served below district is clipped to the area polygon when one exists, else rebuilt from in-scope FIRs only (convex hull + 150 m) — never the district geometry; alert-rule polygons are refused 422 when the area's boundary is not loaded (containment unprovable, fail closed).
3. **Basemap style hand-written** (fill/line, Protomaps v4 layers) — `@protomaps/basemaps` is `status: proposed` in the dependency register; no glyph/sprite requests (hotspot numbers shown in the feature sheet / list view). Freedom granted by the envelope.
4. **Load tool:** autocannon (named by nfr-thresholds NFR-3 / TS-NFR-PERF-02) added as a kavach-api **devDependency** (^8.0.0, MIT, already in the lockfile for apps/api); not in the production closure. One autocannon instance per endpoint so p95 is per endpoint; `RATE_LIMIT_MAX` raised for that process only (100 virtual users share one loopback IP).
5. **Audit rows** are written by the onResponse hook after `inject()` resolves → suites poll for the row (`auditRow`).
6. **Pinned test lists** updated additively: migrate count 11→12, audit catalogue +5 FR-011 audited operations (each asserted to carry `auditAction`), authz IMPLEMENTED_OPERATIONS +18 FR-011 rows with in-scope fixtures; crime heads / recompute assert the authorization outcome only (no CCTNS DB / analytics in that generic app; success paths in trends/map suites).
7. **UI** (sub-executor report): routes accept `?query` hashes (`#/map?area=…` previously fell back to home); map/dashboard code-split with error boundary; trend crime-head picker = filter chips; alerts as cards at every width; CSP gains `worker-src 'self' blob:` (MapLibre worker). Not done: shell open-alert badge, mini-map thumbnail on the plan card.

## 3. Tests run

| Command | Result |
|---|---|
| `npm --workspace apps/kavach-api run test -- map alerts dashboards state-machines trends kpi-views` | 68+ passed (7 files) |
| `npm --workspace apps/kavach-api run test -- authz-matrix audit migrate` | 556 passed |
| `npm --workspace apps/kavach-api run test` (whole suite) | 863 passed, 1 failed = `test/sealed-separation.test.ts` TC-004-58 "operator input missing: eval/sets/sealed.v1.json" (pre-existing P13 operator item, not touched) |
| `npm --workspace apps/kavach-api run test:load -- dashboards` run 1 | p95 dashboards 124 ms, incidents 78, grid 126, heatmap 270, trends 183, alerts 76 ms; 56k–587k requests per endpoint; trends 33 % 400s caused by the harness asking for a head (`WOM`) absent from the fixture master → harness fixed (`61c2983`) |
| playwright kavach (sub-executor, port 57611) crime-map, alert-rules, alerts, role-dashboard, shell, signoff-queue, query-console, a11y-smoke | 261 passed (3 projects) |
| `npm run test:e2e:a11y` (ports 57611–57614) | 50 passed, 0 serious/critical |
| `node scripts/check-locales.mjs` / `check-i18n-usage.mjs` | 0 errors / 0 findings |
| `bash docs/spec/ap-kavach/data-model/verify.sh` | 235 passed, 0 failed |
| `python3 docs/spec/ap-kavach/contracts/validate.py` | PASS |
| `node scripts/check-error-codes.mjs apps/kavach-api` | ok (140 codes) |
| `npm run check:licences` (venv on PATH) | 0 violations |
| `npx tsc -p apps/kavach-api/tsconfig.json --noEmit`, kavach-ui `tsc` + `vite build` | clean |

No test deleted or skipped.

## 4. Check script — last output

Run (log dir `docs/spec/ap-kavach/pipeline/logs/checks/p16-20261203-172531/`, gitignored):
`PATH="$PATH:$PWD/.venv-analytics/bin" KAVACH_UI_PREVIEW_PORT=57611 CITIZEN_PREVIEW_PORT=57612 OFFICER_PREVIEW_PORT=57613 PLATFORM_PREVIEW_PORT=57614 bash docs/spec/ap-kavach/pipeline/checks/p16.sh`
→ **exit 0, GREEN**. (The previous full run `p16-20261203-170144` was RED only on TG-LICENCE: this worktree's analytics venv
had been built with Python 3.9 and lacked pip-licenses; rebuilt with Python 3.12 as in P15 — no code change.)

```text
== P16 exit-criteria ==
  ok   apps/kavach-api/migrations/011_map_dashboards_fr011.sql
  ok   apps/kavach-api/src/routes/map.routes.ts
  ok   apps/kavach-api/src/routes/dashboards.routes.ts
  ok   apps/kavach-ui/src/views/CrimeMap.tsx
  ok   apps/kavach-ui/src/views/RoleDashboard.tsx
  ok   e2e/tests/kavach/crime-map.spec.ts
  ok   e2e/tests/kavach/role-dashboard.spec.ts
  ok   dir apps/kavach-api/src/routes
  ok   P16-X4 analytics.risk_score in apps/kavach-api/src/routes (0)
  ok   P16-X1 kavach-api map/alerts/dashboards/state-machines
  ok   P16-X2 playwright crime-map/alert-rules/alerts/role-dashboard (3 projects)
  ok   P16-X3 load dashboards (NFR-3)
  ok   P16-X5 a11y (0 serious/critical)
  ok   P16-V authz-matrix + audit
  ok   P16-V locales + verify.sh + contracts + error codes + licences
  ok   dir apps/kavach-ui/src
  ok   P16-UI no px media-query breakpoints in apps/kavach-ui/src (0)
  ok   P16-UI no 100vh in apps/kavach-ui/src (0)
  ok   P16-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN before exit (operator): AMB-28 Survey of India depiction check; boundary dataset + licence in analytics.area_boundary (O-1, CAV-B01)
  HUMAN release: manual keyboard + screen-reader pass (AT-FR011-17)
== GREEN — P16 exit-criteria met ==
```

## 5. Exit criteria → evidence

| Criterion | Evidence |
|---|---|
| P16-X1 | `P16-X1.log`: Test Files 4 passed, Tests 55 passed (map, alerts, alerts.state-machines, dashboards) |
| P16-X2 | `P16-X2.log`: 87 passed (crime-map, alert-rules, alerts, role-dashboard × mobile-en / mobile-te / desktop-en) |
| P16-X3 | `P16-X3.log` RESULT (100k FIRs × 3 versions, 100 connections, 5 min warm-up + 15 min measured, MV refreshed every minute): p95 dashboards 313 ms (184 777 req), incidents 218 ms (141 205), grid-counts 288 ms (71 396), heatmap 728 ms (18 922), trends 522 ms (24 597), alerts 151 ms (48 304); error rate 0 on every endpoint — NFR-3 p95 ≤ 2000 ms, ≤ 1 %, ≥ 1000 requests each |
| P16-X4 | 0 matches of `analytics.risk_score` in `apps/kavach-api/src/routes` |
| P16-X5 | `P16-X5.log`: 50 passed, 0 serious/critical (kavach en + te incl. the four new screens) |
| P16-V | authz-matrix + audit ok; check-locales 0 errors, check-i18n-usage 0 findings, verify.sh 235/0, validate.py PASS, error closure ok, TG-LICENCE ok |
| P16-UI | 0 px breakpoints, 0 `100vh`, citizen `<Field label={t(` 0 |

## 6. Traceability (TC / AT → test)

| Case | Test |
|---|---|
| TC-001..003 (AT-FR011-01, AT-FR009-10) | `apps/kavach-api/src/__tests__/map.test.ts:63`, `:80`, `:89` (S1 transfer case inside `:80`) |
| TC-004 (AT-FR008-06) | `map.test.ts:135`, `:149` |
| TC-005..007 | `map.test.ts:166`, `:183`, `:205` |
| TC-008..012 (AT-FR011-02, AT-FR011-E02 server side) | `map.test.ts:221`, `:235`, `:249`, `:262`, `:273` |
| TC-013, TC-014 | `map.test.ts:294`, `:326`ff |
| TC-053 (CAV-B09) | `map.test.ts` "TC-053" + P16-X4 grep |
| TC-015 | `alerts.test.ts:127` (processor + D-1 columns), `kpi-views.test.ts` unit cases |
| TC-016 + MV invariant | `kpi-views.test.ts:46`, `:68` |
| TC-017, TC-018 (AT-FR011-09/10) | `dashboards.test.ts:81` |
| TC-019, TC-020 | `dashboards.test.ts:107`, `:129` |
| TC-021..027 | `dashboards.test.ts:135`, `:152`, `:162`, `:169`, `:194`, `:205`, `:250` |
| TC-028 | `dashboards.test.ts:258` |
| TC-029..033 | `trends.test.ts:53`, `:67`, `:83`, `:98`, `:108` |
| TC-034, TC-035 | `trends.test.ts:136`, `:155`, `:171` |
| TC-036, TC-037 (AT-FR011-03/04) | `alert-rules.test.ts:32`, `:49` |
| TC-038..040 (AT-FR011-05) | `alerts.test.ts:80`, `:96` |
| TC-041 (AT-FR011-06), TC-042 | `alerts.test.ts:117`, `:127` |
| TC-043 | `alerts.test.ts:170` |
| TC-044..047 (AT-FR011-07 per A-12, AT-FR011-08) | `alerts.test.ts:200`, `:213`, `:233`, `:250` |
| TC-048 | `alerts.test.ts:261` |
| TC-049 | `alerts.test.ts:294` |
| TC-050, TC-051, TC-052 | `alert-rules.test.ts:82`ff; audit rows in alerts/map/alert-rules suites; `signoff-audit.test.ts` catalogue |
| TS-SM-01 SM-ALERT T-AL-01..05 + forbidden rows | `alerts.state-machines.test.ts:85`, `:111` (generated from contracts/state-machines.yaml) |
| TS-AUTHZ-01 FR-011 rows | `authz-matrix.test.ts` (18 operations × 17 roles) |
| TC-055 (AT-FR011-11, NFR-3) | `src/__tests__/load/dashboards.load.test.ts` |
| SQL invariants | `fixtures/invariants.ts`, asserted afterEach in alerts / alert-rules / state-machine suites |
| TC-UI-001..006 (AT-FR011-12/13/14, E01..E04) | `e2e/tests/kavach/crime-map.spec.ts:59`, `:75`, `:102`, `:113`, `:126`, `:150` |
| TC-UI-007, 008 (E05, E06) | `alert-rules.spec.ts:50`, `:107` |
| TC-UI-009, 010 (E07) | `alerts.spec.ts:62`, `:92` |
| TC-UI-011..013 (E08..E10) | `role-dashboard.spec.ts:32`/`:51`, `:70`/`:81`, `:91` |
| TC-UI-014 (E11) | `alerts.spec.ts:133`, `role-dashboard.spec.ts:124` |
| TC-UI-015 (AT-FR011-16/18) | `kavach-a11y-smoke.spec.ts:118`ff, `crime-map.spec.ts:178` |
| TC-UI-016 (AT-FR011-19) | `role-dashboard.spec.ts:140`; check-locales |

## 7. Security review (fresh-context subagent) — findings → fix

Scope: `git diff a207357..HEAD` — scope leaks on map/grid/dashboard/alert endpoints, tile-server exposure, XSS in popups, SQLi, audit, rate limits, CAV-B09. No HIGH.

| Id | Sev | Finding | Fix (commit `61c2983`) | Verified by |
|---|---|---|---|---|
| S1 | MEDIUM | `/map/incidents` picked the latest version among in-scope rows → a FIR transferred out of scope still showed its older in-scope version | candidate FIRs first, then latest version, then window + scope filter (`map.routes.ts` incidents SQL) | `map.test.ts` TC-002 transfer case |
| S2 | MEDIUM | nginx `/tiles/martin/` forwarded any GET path (incl. `/catalog`, other sources) | regex location: only `area_boundary/{z}/{x}/{y}` proxied; rest 404 | config review; Martin config itself = later bundle phase (gap §9) |
| S3 | LOW | cursor time accepted loose `Date.parse` strings → 500 | strict ISO regex in `geo/cursor.ts` | `alert-rules.test.ts` keyset case |
| S4 | LOW | narrowing `areaPath` kept an old polygon outside the new area | PATCH re-validates the stored polygon against the new area | `alert-rules.test.ts` patch case |

Checked clean by the reviewer: role guards vs every auth-matrix row; scope on every FIR-derived query (MVs filtered in the API); district-batch clip + in-scope recount; shared tile cache keyed by node only (node already scope-checked; PENDING_SIGNOFFS per user, uncached); SR-ALERT-RECIPIENT predicate + 404 for non-recipients; SR-RULE-CONFIG; bound parameters / LIKE escaping; no `innerHTML`/`setHTML`/`Popup` in the UI; audit on all 5 mutations; no read of the raw risk-score table.

## 8. Remaining risks
- Boundaries: until the operator loads `analytics.area_boundary`, sub-district hotspot shapes are hull approximations and custom rule polygons are refused; the map's initial view uses the AP box.
- Basemap labels absent (no glyph assets requested); `ap.pmtiles` is supplied by the bundle build — in e2e it is mocked (request asserted, content not).
- AMB-16 recipients see district-rule alerts (observed counts at the rule node) even when posted below it — by contract.
- Alert hook adds per-event rule lookups inside the consumer transaction (indexed on `enabled`; error-isolated by savepoint).

## 9. Verification gaps
- TC-054 (Martin catalogue / login grants) and TC-056 (NFR-2 end-to-end on the map) need the demo bundle (Martin container, simulator + Kafka pipeline) — not built in this phase.
- TC-015 ran through the event processor with a stub CCTNS detail (no Kafka); the Kafka path is FR-009's suites.
- a11y suite run by the executor on ports 57611–57614; the check script uses default ports (shared across worktrees with `reuseExistingServer`).

## 9a. Re-run after merging feat/ap-kavach-p01 (P13, P14 provisional, P15) — coordinator request

- Merge `eba8ecc`: conflicts resolved as unions — kavach-api scripts (load-hierarchy-ref, test:load + ingest/reembed-corpus);
  authz-matrix IMPLEMENTED_OPERATIONS / AUTHORIZED_NOT_ANSWERED (FR-005/006 + FR-011); audit catalogue (document.ingest,
  image.analyse + the 5 FR-011 actions); migrate list/count 13 (adds `006_image_fr006.sql` and `011_map_dashboards_fr011.sql`);
  App.tsx routes (images + map / alerts / alert-rules / dashboard); en/te locales (union, 0 duplicate keys); manifest
  phase_runs P14 + P16. `package-lock.json` regenerated with `npm install` (not hand-merged).
- Fix `33420ac`: the regenerated lock resolves recharts to the workspace's 3.8.0, whose line animation rewrote the forecast
  line's `stroke-dasharray` (TC-UI-013 RED ×3); the forecast line is no longer animated, so it stays dashed. No test changed.
- Full `npm --workspace apps/kavach-api run test`: 1077 passed, 1 failed — `test/sealed-separation.test.ts` TC-004-58
  "operator input missing: eval/sets/sealed.v1.json" (pre-existing P13 operator item; RB-P13).
- Fresh `test-env.sh up` → `CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p16.sh` → `down` (no kv-env-*/kv-verify-*
  running; UI ports 57611–57614; `.venv-analytics` Python 3.12): **exit 0, GREEN**, log `p16-20261203-180701` — every
  criterion ok. P16-X3: p95 dashboards 219 ms (239 201 req), incidents 167 ms, grid-counts 213 ms, heatmap 523 ms,
  trends 375 ms, alerts 113 ms; error rate 0 everywhere.

## 10. Operator items (before exit / release)

| Item | Available? |
|---|---|
| AMB-28 Survey of India depiction check (FR-011 O-1, CAV-B01) | **No** — operator; see `docs/reviews/P16-escalation.md` |
| District boundary dataset + licence in `analytics.area_boundary` | **No** — operator. Suggested openly licensed source (not recorded by the executor): OpenStreetMap administrative boundaries for AP from the same OSM extract as the basemap, licence ODbL-1.0, attribution "© OpenStreetMap contributors" (already displayed). Test fixtures use synthetic boxes (`is_synthetic`, CC0-1.0). |
| AP PMTiles extract + glyphs/sprites (DEP-ASSET-PROTOMAPS-BASEMAPS) | bundle build (later phase) |
| Manual keyboard + screen-reader pass (AT-FR011-17) | release item |

Contract amendments the LLD lists (A-1..A-12) are already reflected in the contracts read by this phase; none requested.
