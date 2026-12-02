# FR-001 test corrections (AC-001-3)

*Phase P01 (AP KAVACH), branch `feat/ap-kavach-p01`, date of the implementing commits: 2026-12-02.*
*Source: `docs/spec/ap-kavach/lld/FR-001.md` Part E (TX-01..TX-13) and Part F; operator decision Q-2 (2026-12-02) approved the oracle corrections OD-1..OD-4, which cover the five ORACLE-class rows of LLD §3 (D02, D18, F12, F13, S08) plus the two engine-409 rows that surface with them (F16, M04).*

No test file was deleted and no test was skipped (`git diff --diff-filter=D --name-only main -- apps/*/src/__tests__` is empty; the static guard `grep -rn "skipIf(!dbReady\|skipIf(!token"` over the three suites returns 0). Every other failing test was fixed in code (FX-01..FX-23).

## Oracle-defect entries (expected behaviour changed; operator-approved, Q-2)

- **OD-1** dopams `auth.test.ts`: `user_type` is a free-text account category (default `OFFICER`). The admin seed has set `OFFICER` since the test was written (`555545b`), and no code derives privilege from it. Admin privilege is the `ADMINISTRATOR` role, which the corrected assertion checks.
- **OD-2** dopams `ingestion.test.ts`: the dead-letter list contract is `{ items, total }` (shared `createDeadLetterQueue.listFailed`, consumed as `d.items` by `apps/dopams-ui/src/views/PlatformConnectors.tsx:102`). The route and test were added together in `51454a2` and never agreed.
- **OD-3** forensic `pagination.test.ts`: out-of-range paging is rejected by schema (`maximum: 200`, `minimum: 0`), and that is the platform contract (asserted by social-media `pagination.test.ts`, "limit exceeding maximum (200) is rejected by schema validation"). The handler-level clamp is unreachable.
- **OD-4** forensic `report-publish-validation`, forensic `case-close-check`, social-media `workflow`: since `dae019c` the workflow engine is the single source of truth for transitions. Invalid transitions return 409 with the engine code (`INVALID_STATE`, `TRANSITION_NOT_FOUND`), consistent with `error-taxonomy.yaml` (forbidden transitions are 409) and the DOPAMS workflow tests.

The five ORACLE-class failures of LLD §3 and the correction that covers each:

| # | LLD row | File › test | Correction |
|---|---|---|---|
| 1 | D02 | dopams `auth.test.ts` › returns user and token for valid credentials (admin) | OD-1 |
| 2 | D18 | dopams `ingestion.test.ts` › returns dead-letter entries | OD-2 |
| 3 | F12 | forensic `pagination.test.ts` › clamps limit to maximum of 200 | OD-3 |
| 4 | F13 | forensic `pagination.test.ts` › handles negative offset gracefully | OD-3 |
| 5 | S08 | social-media `workflow.test.ts` › invalid transitionId on existing alert | OD-4 |

F16 (forensic `report-publish-validation` › invalid transition from DRAFT, IMPL + ORACLE) and M04 (forensic `case-close-check`, ORACLE, hidden by the 62) take the same OD-4 correction.

## TX-01..TX-13 (file, test, before, after, reason)

| ID | File | Test(s) | Before | After | Reason | Expectation changed? |
|---|---|---|---|---|---|---|
| TX-01 | `apps/dopams-api/src/__tests__/crud.test.ts` | POST leads / cases / subjects creates … | create calls as `officer1` (INVESTIGATING_OFFICER) | create calls as `analyst1` (INTELLIGENCE_ANALYST, new seed user) | D-5: the role guards (dae019c) follow the BRD; officer1 is correctly refused | No |
| TX-01 | `apps/dopams-api/src/__tests__/content-monitoring.test.ts` | 3 transition tests, rule create, rule DELETE | `officer1` | `analyst1` | D-5 (`requireContentAction`) | No |
| TX-01 | `apps/dopams-api/src/__tests__/workflow.test.ts` | every test from "Lead transitions" to the end (officer calls) | `officer1` | `analyst1` (supervisor calls keep `supervisor1`) | D-5 (`requireLeadCreate`, `requireLeadTransition`, `requireCaseAction`) | No |
| TX-01 | `apps/dopams-api/src/__tests__/notes.test.ts` | `beforeAll` lead creation (DS1) | lead created as `officer1` | lead created as `analyst1` | D-5; the suite's 6 tests now run | No |
| TX-01 | `apps/dopams-api/scripts/seed.ts` | — | no analyst user | `analyst1` / INTELLIGENCE_ANALYST after `supervisor1` | D-5 | — |
| TX-02 | `apps/dopams-api/src/__tests__/assertion-conflict.test.ts` | resolve with invalid id returns 404 | payload `{ resolution: "ACCEPT_A" }` | `{ resolvedSource: "SOURCE_A" }` | fixture did not match the route schema, so validation answered before the 404 path | No |
| TX-03 | `apps/dopams-api/src/__tests__/watchlist-priority.test.ts` | check-alert nonexistent → 404 | no body | `payload: { subjectId: "00000000-0000-0000-0000-000000000001" }` | fixture omitted the required body | No |
| TX-04 | `apps/dopams-api/src/__tests__/evidence-coc.test.ts` | creates evidence with SHA-256 | `test-evidence.txt`, `text/plain` | `test-evidence.pdf`, `application/pdf` (assertion follows the file name) | FR-02 MIME allow-list | No |
| TX-05 | `apps/dopams-api/src/__tests__/auth.test.ts` | valid credentials (admin) | `expect(body.user.user_type).toBe("ADMINISTRATOR")` | `expect(body.user.roles).toContain("ADMINISTRATOR")` | OD-1 | **Yes (OD-1)** |
| TX-06 | `apps/dopams-api/src/__tests__/ingestion.test.ts` | dead-letter entries | `entries` (2 assertions) | `items` | OD-2 | **Yes (OD-2)** |
| TX-07 | `apps/forensic-api/src/__tests__/pagination.test.ts` | "clamps limit to maximum of 200", "handles negative offset gracefully (clamps to 0)" | expect 200 | renamed "rejects limit above the maximum of 200 with 400" / "rejects a negative offset with 400"; expect 400 | OD-3 | **Yes (OD-3)** |
| TX-08 | `apps/forensic-api/src/__tests__/report-publish-validation.test.ts` | rejects invalid transition from DRAFT state | 400 `INVALID_TRANSITION` | 409 `INVALID_STATE` | OD-4 | **Yes (OD-4)** |
| TX-08 | `apps/forensic-api/src/__tests__/case-close-check.test.ts` | "returns 400 for invalid transition from current state" | 400 `INVALID_TRANSITION` | renamed "returns 409 for invalid transition from current state"; 409 `INVALID_STATE` | OD-4 | **Yes (OD-4)** |
| TX-08 | `apps/social-media-api/src/__tests__/workflow.test.ts` | invalid transitionId on existing alert | "… returns 400"; 400 `INVALID_TRANSITION` | "… returns 409"; 409 `TRANSITION_NOT_FOUND` | OD-4 (the title is renamed so it matches the assertion) | **Yes (OD-4)** |
| TX-09 | `apps/forensic-api/src/__tests__/notes.test.ts` | activity for non-existent entity | `NON_EXISTENT_UUID` (nil UUID) | `randomUUID()` | D-6: the nil UUID is the audit logger's "no entity" sentinel; the expected empty array is unchanged | No |
| TX-09 | `apps/social-media-api/src/__tests__/audit-chain.test.ts` | activity for non-existent entity | nil UUID literal | `randomUUID()` | D-6 | No |
| TX-10 | `apps/forensic-api/src/__tests__/workflow.test.ts` | creates a DRAFT case and activates it | `{ title }` | `GET /auth/me`, then `{ title, caseType: "MOBILE_DEVICE", assignedTo: me.userId }` | AC-FR-01-02 needs type and owner; FX-22 makes the owner settable | No |
| TX-11 | `apps/forensic-api/src/__tests__/pagination.test.ts` | respects offset parameter | two reads over all cases | creates two cases tagged `caseType: PAGINATION-<uuid>` (each asserted 201), pages with `&case_type=<tag>` | test race with parallel files (M07) | No |
| TX-12 | forensic `admin-permission-set` (2), `dopams-sync-idempotency` (1), `report-approval` (3); social-media `actor-risk-recalc` (1), `alert-export-watermark` (2), `four-eyes` (1), `queue-routing` (6) | 16 tests | `it.skipIf(!dbReady \|\| !token)` (always skipped at collection) | `it.skipIf(!DB_READY)` + `import { DB_READY } from "../test-db-ready"` | §3.4; the tests now run | No |
| TX-13 | `apps/{dopams,forensic,social-media}-api/vitest.config.ts` | — | — | `test.env: { AUTH_DIRECT_LOGIN: "true" }` | CAV-008 / D-2 (inert until FR-015 adds the flag) | No |

## New tests added (test spec `lld/FR-001-tests.md`; not corrections)

TC-001..TC-006 `apps/dopams-api/src/__tests__/migration-runner.test.ts`; TC-020..TC-022 `apps/{forensic,social-media}-api/src/__tests__/geofence-mapper.unit.test.ts`; TC-023/024 forensic `geofence.test.ts`; TC-025 `packages/api-core/src/__tests__/role-guard.test.ts`; TC-026 dopams `config-governance.test.ts`, forensic and SM `config.test.ts`; TC-027 dopams `task.test.ts`; TC-028/029 SM `saved-search.test.ts`; TC-030 SM `case-timeline.test.ts`; TC-031..TC-037 dopams `dedup`, `ecourts`, `interrogation`, `jurisdiction`, `unocross-drafts`, `ocr-threshold`, `evidence-coc`; TC-038 forensic `alert-lifecycle`; TC-039 forensic `report-publish-validation`; TC-040..TC-040d forensic `report-approval`; TC-041/044 forensic `crud`; TC-042 forensic `gallery-view`; TC-043 forensic `finding`. TC-050 is the static TX-13 check; TC-051..053 belong to FR-015 (P05). TC-010..TC-018 are the SQL/runbook checks of `fr001-verify.sh` and §5.3.
