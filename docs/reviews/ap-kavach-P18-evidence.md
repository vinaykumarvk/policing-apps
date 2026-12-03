# AP KAVACH P18 — Patrol and resource recommendations (FR-014): evidence

Branch `ap-kavach-p18` (base `feat/ap-kavach-p01` @ `e009ea9`). Commits: `19195e1` (analytics AN-005), `d541b31`
(kavach-api), `c85a69b` (kavach-ui + e2e), `a53fa74` (review fixes), plus the evidence/manifest commit.

## Phase-executor block

```text
objective: FR-014 — migration 014, synthetic station-strength loader, recommend.py (AN-005), recommendation routes with
  shift expiry, PATROL_RECOMMENDATION MODIFY validator wiring, PatrolPlan renderer, kavach-ui SCR-011 (LLD FR-014).
changed_files:
  services/analytics: kavach_analytics/recommend.py (new), app.py (AN-005 route), devenv.py (tag "reco" → p18-analytics-reco-*,
    127.0.0.1:57810/57811), tests/test_recommend.py (new), tests/test_auth.py (AN-005 in TS-AN-AUTH-01), tests/conftest.py +
    pyproject.toml (marker recodb, file-selected like evaldb)
  apps/kavach-api: migrations/014_recommendations_fr014.sql; scripts/load-station-strength.ts; src/recommendations/{constants,
    shift,payload,create,read,issue,schedule-job}.ts; src/routes/recommendations.routes.ts; src/app.ts (registration);
    src/analytics/client.ts (typed AN-005); src/worker/jobs.ts (patrol-plan-schedule); src/dashboards/kpis.ts (ISSUED_PLAN uses
    read.ts effectiveAreas); package.json (load-station-strength script); tests: recommendations.test.ts,
    recommendations.state-machines.test.ts, fixtures/fr014.ts (new); authz-matrix, analytics-client, signoff-audit, migrate,
    dashboards tests and fixtures/fr011.ts (updated, see §4)
  apps/kavach-ui: views/Recommendations.tsx, components/recommendations/{AllocationParts,RecoMap}.tsx, api/recommendations.ts,
    styles/recommendations.css (new); App.tsx, routes.tsx (analyst nav, R-05), api/client.ts (error details),
    components/signoff/renderers/PatrolPlan.tsx, components/signoff/SignoffDecisionForm.tsx (MODIFY editor), locales/{en,te}.ts
    (84 keys each), __tests__/i18n.test.tsx
  e2e/tests/kavach: recommendations.spec.ts (new), role-dashboard.spec.ts (AT-FR011-E09), shell.spec.ts (analyst nav, R-05)
tests_run: see §2 (check script GREEN, run p18-20261203-231648) and §3
results: P18-X1..X4 GREEN; P18-V, P18-UI GREEN; HUMAN item recorded (O-2)
traceability_updates: §5 (docs/spec/traceability.json absent — table here)
remaining_risks: §6
verification_gaps: §6
```

## 1. Key decisions honoured (path:line)

| Decision | Where |
|---|---|
| Only the scheduler or a district crime analyst requests (R-04, D-17); SP/CP+ and SDPO/ACP/CI/SHO → 403 | `apps/kavach-api/src/routes/recommendations.routes.ts` (step 0 + DISTRICT posting check); test `recommendations.test.ts:187` |
| Scheduler `requested_by = system:kavach:patrol-scheduler`, worker login, audited | `src/recommendations/schedule-job.ts`; test `recommendations.test.ts:202` (AT-FR014-10) |
| SP (rank 4) signs within the shift via the FR-012 queue → `signOffAndApply`; requester ≠ signer | `recommendations.test.ts:310`, `:330` |
| Shifts IST 06–14 / 14–22 / 22–06, expires_at = shift end | `src/recommendations/shift.ts`; `recommend.py shift_window_utc`; tests `recommendations.test.ts:89,100`, `test_recommend.py:49` |
| DB refuses issue after shift end (CAV-B10) | `migrations/014_recommendations_fr014.sql` (guard `r.expires_at <= now()`); `recommendations.state-machines.test.ts:100` |
| APPROVED `hotspot_kde` only (DBSCAN/KMEANS never serve) | `recommend.py run_compute` (`require_serving(conn, "hotspot_kde")`); `create.ts` re-checks name + APPROVED; tests `test_recommend.py:216` (approved DBSCAN → still 503), `recommendations.test.ts:283` |
| Allocation bounded by synthetic, labelled strength | `recommend.py dhondt/plan`; `payload.ts checkAnswer`; MODIFY `signoff/modify-validators.ts`; UI badge in `AllocationParts.tsx` |
| Downstream reads `usablePayload` only | `src/recommendations/read.ts effectiveAreas`; `dashboards/kpis.ts` ISSUED_PLAN |
| Person risk scores never used (v_risk_score_usable rule untouched) | AN-005 reads `analytics.fir_current`, `kavach.station_strength`, `analytics.hotspot_result` only |

## 2. Exit criteria → evidence

Last run: `CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p18.sh` → exit 0, logs `docs/spec/ap-kavach/pipeline/logs/checks/p18-20261203-231648/`:

```
  ok   P18-X1 kavach-api recommendations + state-machines
  ok   P18-X2 analytics test_recommend
  ok   P18-X3 playwright recommendations + role-dashboard
  ok   P18-X4 data-model/verify.sh
  ok   P18-V analytics auth + analytics-client + authz/audit
  ok   P18-V contracts + locales
  ok   P18-UI no px media-query breakpoints in apps/kavach-ui/src (0)
  ok   P18-UI no 100vh in apps/kavach-ui/src (0)
  ok   P18-UI CLAUDE.md <Field label={t(...)}> anti-pattern in apps/citizen/src (0)
  HUMAN release: synthetic station-strength labelling accepted for demos (FR-014 O-2)
== GREEN — P18 exit-criteria met ==
```

| Criterion | Log |
|---|---|
| P18-X1 | `…/P18-X1.log` (recommendations 25, recommendations.state-machines 7, alerts.state-machines 15 — all pass) |
| P18-X2 | `…/P18-X2.log` (12 passed incl. TC-011 on p18-analytics-reco-*) |
| P18-X3 | `…/P18-X3.log` (recommendations + role-dashboard on mobile-en, mobile-te, desktop-en incl. AT-FR011-E09) |
| P18-X4 | `…/P18-X4.log` (0 failed) |

## 3. Other runs

- Focused kavach-api: `npm --workspace apps/kavach-api run test -- recommendations state-machines authz-matrix analytics-client migrate signoff-audit dashboards` → 8 files, 911 tests passed.
- analytics: `pytest -q` (default unit run) → 108 passed; `pytest -q tests/test_recommend.py tests/test_auth.py` green.
- kavach-ui (fork run): full kavach Playwright suite 393 passed (KAVACH_UI_PREVIEW_PORT=57851); `npm --workspace apps/kavach-ui run test` 16/16; `check-locales` 0/0; `check-i18n-usage` 0 findings; `tsc --noEmit` clean.
- `python3 docs/spec/ap-kavach/contracts/validate.py` → PASS.
- Full kavach-api suite after the review fixes (`npm --workspace apps/kavach-api run test`): 41 of 42 files, 1322 of 1323 tests passed. The single failure is `test/sealed-separation.test.ts` TC-004-58. It fails with "operator input missing: eval/sets/sealed.v1.json". This is the known operator-blocked item from P13 (RB-P13). It is unrelated to FR-014.

## 4. Tests changed (none weakened)

| File | Change | Why |
|---|---|---|
| `authz-matrix.test.ts` | 4 FR-014 ops added with real fixtures; create sdpo/acp "conditional" cells assert 403 | R-04 / D-17 / AT-FR014-10 (see escalation-free note A below) |
| `signoff-audit.test.ts` | two FR-014 audited ops added + route-config assertion | TS-AUDIT-01 closure |
| `migrate.test.ts` | 014 in the applied order; count 15 | new migration |
| `dashboards.test.ts` TC-026 | plans via the FR-014 fixture; the pending plan moved to Palnadu (one live plan per slot, D-9); PENDING asserted at RANGE level | the old fixture violated the FR-014 SQL invariants (no subject_ref, object-shaped stations, two live plans per slot) |
| `fixtures/fr011.ts newModelVersion` | moves the born-CANDIDATE row to the requested status | AM-013-1 (P17) made TC-024 FORECAST_4W fail on the base; fixture restored |
| `i18n.test.tsx`, `shell.spec.ts` | analyst nav includes Patrol plans (exact lists kept) | handoff Amendment R-05 |

## 5. Traceability

| TC / acceptance | Test |
|---|---|
| TC-001..TC-010 | `services/analytics/tests/test_recommend.py:49,58,66,71,85,102,110,117,134,144` |
| TC-011 (AN-005 contract) | `test_recommend.py:216` |
| TC-001 (ts), AT-FR014-09 | `apps/kavach-api/src/__tests__/recommendations.test.ts:89,100` |
| TC-012, AT-FR014-01, AT-FR014-03, TC-023, AT-FR012-02 | `recommendations.test.ts:116,151` |
| TC-013, AT-FR014-02, AT-FR014-10, TC-035 | `recommendations.test.ts:174,187,202` |
| TC-014 / TC-015 / TC-016, AT-FR014-08 | `recommendations.test.ts:247,265,283` |
| TC-018 / TC-019, AT-FR012-34, TC-036 / TC-020 / TC-021, AT-FR012-20 | `recommendations.test.ts:310,330,336,369,378` |
| TC-022, AT-FR014-04, TC-025, TC-028 (API), TC-030, AT-FR012-22 | `recommendations.test.ts:400,424,435,445` |
| TC-031, AT-FR014-07 | `recommendations.test.ts:457` |
| TC-032, TC-033 | `recommendations.test.ts:482,511` |
| TC-034 | `recommendations.test.ts:549` |
| TC-017, TC-024, TC-026, TC-027, TC-028 (DB), TC-029, migration 014 | `recommendations.state-machines.test.ts:41,52,71,89,100,111,120` |
| AT-FR014-05 / -06 | `test_recommend.py:117,134` (+ `payload.ts checkAnswer` refuses an over-strength answer, `recommendations.test.ts:283`) |
| SQL invariants | `fixtures/fr014.ts FR014_INVARIANTS`, asserted after every case in both suites |
| TS-AN-AUTH-01 (FR-014) | `test_auth.py` (route list), `analytics-client.test.ts` AN-005 block |
| TC-UI-001..010, AT-FR014-E01/E02/E03 | `e2e/tests/kavach/recommendations.spec.ts:199,226,247,271,291,324,342,360,368,385` |
| AT-FR011-E09 | `e2e/tests/kavach/role-dashboard.spec.ts:91` |

## 6. Review findings → fixes

Security review (`.claude/skills/security-review/SKILL.md`) by a fresh-context reviewer over `git diff e009ea9..HEAD`: no CRITICAL/HIGH.

| # | Sev | Finding | Resolution |
|---|---|---|---|
| R1 | MED | auth-matrix AUTH-KAV-REC-001 / SR-RECO-DISTRICT still allow sdpo/acp ("DSP at the district") | Code follows requirements v1.9 R-04, LLD D-17 and AT-FR014-10 (higher precedence; user decision). **Amendment request** (not edited): set sdpo/acp to deny, drop "DSP". Note A. |
| R2 | MED | analyst conflicting with a scheduler plan is sent to a plan it cannot open (404) | Fixed `Recommendations.tsx`: selects only a visible plan, else shows `reco.exists` (a53fa74) |
| R3 | LOW | analytics-defect 500 echoed internal reason | Fixed `create.ts`: generic message, reason in the log; asserted `recommendations.test.ts:283` |
| R4 | LOW | explanation `bandwidthM` null when the version lacks it while analytics used 500 | Fixed: same 500 m fallback recorded (`constants.ts DEFAULT_BANDWIDTH_M`) |
| R5 | LOW | analyst + below-district officer role could request | Fixed: any officer role refuses; test added `recommendations.test.ts:187` |
| R6 | LOW | CI visibility assertion could pass on an empty list | Fixed: exact station sets |

Other notes:
- **A.** TC-018 expects `AI_SIGNOFF_OUT_OF_SCOPE` for SDPO GNT1 through the queue; LLD FR-012 API-SIGN-003 step 3 (and the P11 S3 fix) answers 404 for an output outside the caller's scope. The test asserts 404 on the route and `AI_SIGNOFF_OUT_OF_SCOPE` from `signOffAndApply` directly — both oracles honoured; FR-014-tests TC-018 wording is an amendment candidate.
- **B.** TC-024 "B pending + A's sign-off → composite FK": the BEFORE-INSERT guard fires first (`RECOMMENDATION_NOT_SIGNED`); the FK path is asserted with B signed. Amendment candidate for the test-spec wording.
- **C.** integration-map schedules lack `patrol-plan-schedule` (LLD A-7) and AN-005's body uses `actingUserId/scopePaths` like every existing analytics route (the contract writes `actor{}`), unchanged convention — contract amendment candidates.
- **D.** `requestedBy` for scheduled plans is `system:kavach:patrol-scheduler` (LLD D-16/D-17); AT-FR014-10 says "requester 'system'" — the UI shows "System".

**Amendment round (2026-12-03).** I merged feat/ap-kavach-p01 twice: d161b8d, which amends FR-014-tests TC-018 and TC-024, then the contracts commit, which aligns the auth-matrix (analyst or scheduler only) and the integration-map (`patrol-plan-schedule`). That resolves R1, A, B and the schedule part of C. The tests now assert the exact amended outcomes:
- **TC-018** (`recommendations.test.ts:313`):
  - sdpo_gnt1, a rank-3 posting covering the district → 403 `AI_SIGNOFF_RANK`.
  - SP Krishna → 404 from the queue.
  - Requesting analyst → `AI_SIGNOFF_SELF` on the write path (`signOffAndApply`). On the queue route the analyst is refused earlier with 403 `FORBIDDEN`, because auth-matrix kavachForwardSignoff denies the analyst role.
  - 0 `ai_signoff` rows, then the SP's CONCUR returns 201.
- **TC-024** (`recommendations.state-machines.test.ts:71`):
  - (1) B pending, A's sign-off → `RECOMMENDATION_NOT_SIGNED`.
  - (2) B signed, A's sign-off → `RECOMMENDATION_OUTPUT_MISMATCH` (from fk_issue_signoff).
  - (3) B signed, random sign-off id → `RECOMMENDATION_OUTPUT_MISMATCH`.
  - 0 issue rows after each case.
  - Wording note for (1): when A's *output_id* is also passed, the DDL guard checks the output first and answers `RECOMMENDATION_OUTPUT_MISMATCH`. This is asserted separately. Case (1) therefore uses B's own output.

Check re-run on a fresh environment after both merges: `p18-20261203-233051`, exit 0, all criteria GREEN.

Remaining risks / verification gaps: no live analytics service + kavach-api end-to-end run (kavach-api uses a stub; the AN-005 service is tested separately against a real DB); SCR-010 renderer has no map thumbnail (table only); synthetic strength labelling for demos is an operator release item (O-2); token usage not measured (turn-count fallback).

## 7. Operator items

- Release: accept synthetic station-strength labelling for demos (FR-014 O-2).
- Contract amendments R1 / C, test-spec wording A / B (no code change needed).
