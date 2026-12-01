# Test baseline after enabling DB-backed tests — 2026-12-01

Before: every DB-backed test skipped (`it.skipIf(!dbReady)` evaluated before `beforeAll`). After the harness fix, against a fresh migrated + seeded Postgres 16:

| App | Passed | Failed | Skipped |
|---|---|---|---|
| dopams-api | 338 | 32 | 6 |
| forensic-api | 349 | 22 | 6 |
| social-media-api | 524 | 8 | 10 |

The 62 failures were already present but never ran. Main cause: schema drift — code uses objects no migration creates on a fresh database. `packages/api-core/src/migrations/shared/*` (e.g. `config_governance`) is applied by no migration runner.

## Database errors during the run (count · error)

```
6 new row for relation "ocr_job" violates check constraint "ocr_job_review_status_check"
4 column e.artifact_id does not exist
4 column "action" of relation "custody_event" does not exist
3 column "assigned_to" does not exist
2 null value in column "fence_type" of relation "geofence" violates not-null constraint
2 insert or update on table "ocr_job" violates foreign key constraint "ocr_job_evidence_id_fkey"
2 column "role_label" does not exist
1 relation "llm_provider_config" does not exist
1 relation "entity_extraction" does not exist
1 relation "dopams_interrogation_ref_seq" does not exist
1 relation "dopams_dossier_ref_seq" does not exist
3 relation "config_governance" does not exist
1 operator does not exist: jsonb - jsonb
1 column sp.name does not exist
2 column "unit_name" (of relation "organization_unit") does not exist
1 column "title" does not exist
1 column "result_count" does not exist
1 column "parent_id" does not exist
1 column "id_number" does not exist
1 column "created_by" of relation "saved_search" does not exist
1 column "artifact_id" does not exist
1 bind message supplies 2 parameters, but prepared statement "" requires 0
```

## Failing tests by file

### dopams-api

- src/__tests__/notes.test.ts [ src/__tests__/notes.test.ts ]
- src/__tests__/assertion-conflict.test.ts > Assertion Conflict Routes (FR-04 AC-05) > POST /api/v1/subjects/conflicts/:conflictId/resolve with invalid id returns 404
- src/__tests__/auth.test.ts > Auth – POST /api/v1/auth/login > returns user and token for valid credentials (admin)
- src/__tests__/config-governance.test.ts > Config Governance Routes > GET /api/v1/config/versions returns config versions list
- src/__tests__/config-governance.test.ts > Config Governance Routes > POST /api/v1/config/versions creates a draft config version
- src/__tests__/config-governance.test.ts > Config Governance Routes > GET /api/v1/config/versions/:id returns 404 for non-existent version
- src/__tests__/content-monitoring.test.ts > Content Monitoring — FR-19 > POST /api/v1/content/:id/transition transitions NEW → REVIEWING
- src/__tests__/content-monitoring.test.ts > Content Monitoring — FR-19 > POST /api/v1/content/:id/transition transitions REVIEWING → ESCALATED
- src/__tests__/content-monitoring.test.ts > Content Monitoring — FR-19 > POST /api/v1/content/:id/transition rejects invalid transition
- src/__tests__/content-monitoring.test.ts > Monitoring Rules — FR-19 > POST /api/v1/content/rules creates monitoring rule
- src/__tests__/crud.test.ts > Leads CRUD > POST /api/v1/leads creates a new lead
- src/__tests__/crud.test.ts > Cases CRUD > POST /api/v1/cases creates a new case
- src/__tests__/crud.test.ts > Subjects CRUD > POST /api/v1/subjects creates a new subject
- src/__tests__/dedup.test.ts > Dedup Routes > POST /api/v1/dedup/scan triggers scan and returns count
- src/__tests__/ecourts-confidence.test.ts > eCourts Confidence Scoring — FR-06 > court case with confidenceScore < 0.6 gets review_status=AMBIGUOUS
- src/__tests__/ecourts-confidence.test.ts > eCourts Confidence Scoring — FR-06 > court case with confidenceScore >= 0.6 gets AUTO_MATCHED
- src/__tests__/ecourts.test.ts > eCourts Routes > GET /api/v1/court-cases/:id returns 404 for missing UUID
- src/__tests__/evidence-coc.test.ts > Evidence Chain of Custody — FR-22 > POST /api/v1/evidence creates evidence with SHA-256 hash
- src/__tests__/ingestion.test.ts > Ingestion Routes > GET /api/v1/ingestion/dead-letter returns dead-letter entries
- src/__tests__/interrogation.test.ts > Interrogation Report Routes > GET /api/v1/interrogation-reports/:id/pdf returns 404 for non-existent report
- src/__tests__/jurisdiction.test.ts > Jurisdiction Routes > GET /api/v1/units returns units array
- src/__tests__/jurisdiction.test.ts > Jurisdiction Routes > POST /api/v1/units creates a unit
- src/__tests__/jurisdiction.test.ts > Jurisdiction Routes > POST /api/v1/units/refresh-cache triggers refresh
- src/__tests__/ldap-auth.test.ts > LDAP Auth Stub — FR-01 > POST /api/v1/auth/ldap rejects additional properties
- src/__tests__/task.test.ts > Task Routes > POST /api/v1/tasks/:id/action returns 404 for missing task
- src/__tests__/taxonomy.test.ts > Classification Threshold Routes > POST /api/v1/classification-thresholds creates a threshold
- src/__tests__/unocross-drafts.test.ts > Unocross Drafts — FR-07 AC-03/04/05 > POST /api/v1/unocross/drafts creates draft from template
- src/__tests__/watchlist-priority.test.ts > Watchlist Priority & Alert Suppression (FR-13) > POST /api/v1/watchlists/:id/check-alert with nonexistent id returns 404
- src/__tests__/workflow.test.ts > Lead transitions > GET /api/v1/leads/:id/transitions returns transitions for a lead
- src/__tests__/workflow.test.ts > Lead transitions > POST /api/v1/leads/:id/transition returns 409 for invalid transition
- src/__tests__/workflow.test.ts > Case transitions > GET /api/v1/cases/:id/transitions returns transitions for an OPEN case
- src/__tests__/workflow.test.ts > Case transitions > POST /api/v1/cases/:id/transition returns 409 for invalid transition on OPEN case
- src/__tests__/workflow.test.ts > Case transitions > POST /api/v1/cases/:id/transition succeeds for START_INVESTIGATION with supervisor role

### forensic-api

- src/__tests__/alert-lifecycle.test.ts > Alert Lifecycle — GET /api/v1/alert-rules > returns an array of alert rules
- src/__tests__/alert-lifecycle.test.ts > Alert Lifecycle — POST /api/v1/alert-rules > creates an alert rule
- src/__tests__/config.test.ts > Config — GET /api/v1/config/roles > lists available roles
- src/__tests__/crud.test.ts > CRUD — Cases > POST /api/v1/cases creates a new case
- src/__tests__/finding.test.ts > Findings — GET /api/v1/cases/:caseId/findings > returns empty array for non-existent case
- src/__tests__/gallery-view.test.ts > Gallery — GET /api/v1/search/gallery > returns items array with expected fields
- src/__tests__/gallery-view.test.ts > Gallery — GET /api/v1/search/gallery > filters by type parameter
- src/__tests__/gallery-view.test.ts > Gallery — GET /api/v1/search/gallery > supports pagination with page and limit
- src/__tests__/geofence.test.ts > Geofences — POST /api/v1/geofences > creates a geofence
- src/__tests__/mfa-enforcement.test.ts > MFA — Regular endpoints work without MFA > GET /api/v1/search/gallery works with standard auth token
- src/__tests__/notes.test.ts > Activity — GET /api/v1/:entityType/:entityId/activity > returns empty activity for non-existent entity
- src/__tests__/pagination.test.ts > Pagination — Cases > clamps limit to maximum of 200
- src/__tests__/pagination.test.ts > Pagination — Cases > handles negative offset gracefully (clamps to 0)
- src/__tests__/report-publish-validation.test.ts > Report publish validation — FR-11 AC-04 > POST /api/v1/reports/:id/transition returns 404 for non-existent report
- src/__tests__/report-publish-validation.test.ts > Report publish validation — FR-11 AC-04 > POST /api/v1/reports/:id/transition returns 400 when transitionId is missing
- src/__tests__/report-publish-validation.test.ts > Report publish validation — FR-11 AC-04 > rejects invalid transition from DRAFT state
- src/__tests__/report-publish-validation.test.ts > Report publish validation — FR-11 AC-04 > rejects request with extra properties in body
- src/__tests__/report-publish-validation.test.ts > Report publish validation — FR-11 AC-04 > rejects request with invalid UUID in params
- src/__tests__/task.test.ts > Tasks — POST /api/v1/tasks/:id/action > returns 404 for non-existent task
- src/__tests__/workflow.test.ts > Workflow — Case transitions > creates a DRAFT case and activates it
- src/__tests__/workflow.test.ts > Workflow — Finding transitions > returns 409 for transition on non-existent finding
- src/__tests__/workflow.test.ts > Workflow — Report transitions > creates a report and submits it for approval

### social-media-api

- src/__tests__/audit-chain.test.ts > Social Media API — Audit Chain > GET /api/v1/:entityType/:entityId/activity > returns empty activity array for non-existent entity
- src/__tests__/case-timeline.test.ts > Social Media API — Case Timeline & Supervisor Close (FR-12) > Supervisor Close (FR-12) > POST /api/v1/cases/:id/supervisor-close with analyst role returns 403
- src/__tests__/config.test.ts > Social Media API — Config > GET /api/v1/config/roles returns roles array
- src/__tests__/geofence.test.ts > Social Media API — Geofence > POST /api/v1/geofences creates a geofence
- src/__tests__/saved-search.test.ts > Social Media API — Saved Searches > GET /api/v1/saved-searches returns array with total
- src/__tests__/saved-search.test.ts > Social Media API — Saved Searches > POST /api/v1/saved-searches creates a saved search
- src/__tests__/task.test.ts > Social Media API — Tasks > POST /api/v1/tasks/:id/action with non-existent task returns 404
- src/__tests__/workflow.test.ts > Social Media API — Workflow Transitions > Alert transitions > POST /api/v1/alerts/:id/transition with invalid transitionId on existing alert returns 400

Fixing these is the first deliverable of remediation Phase 1 (green baseline before gated pipelines).
