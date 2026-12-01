# Data model — AP KAVACH Phase 0 + Phase 1

Version 1.0 · 2026-12-02 · Inputs: `docs/spec/ap-kavach/requirements.md` v1.6 (Gate A CONDITIONAL, signed off), live schema introspection `docs/spec/ap-kavach/live-schema-introspection.txt`.

DDL (source of truth for table/column names):

| File | Database | Purpose |
|---|---|---|
| `schema-cctns-sim.sql` | `cctns_sim` (new) | CCTNS simulator: masters, IIF-1…7 transactions, outbox, planted truth, scope + RLS |
| `schema-kavach.sql` | `kavach` (new) | Query service, documents, integration hub, analytics store, model registry/evaluation, alerts, recommendations |
| `schema-ai-signoff.sql` | `kavach`, `dopams`, `forensic`, `social_media` | Universal AI sign-off gate (shipped by `packages/ai-signoff`) |
| `schema-amendments.sql` | `policing_platform`, `dopams`, `forensic`, `social_media` | Hierarchy, postings, superset enum, link columns |

## 1. Database topology

- **`cctns_sim`** stands in for the external CCTNS. It is a separate database so kavach never joins to it directly except through (a) the connector (events) and (b) the read-only query role `kavach_query` for FR-004. In real mode (b) points at a CCTNS read replica.
- **`kavach`** holds everything KAVACH owns; schema `kavach` for application tables, schema `analytics` for the time-series/GIS store.
- Images: PostgreSQL 16 + PostGIS + pgvector + TimescaleDB Apache-2 build (`deploy/kavach-db/Dockerfile`, `timescaledb.license=apache`). Existing app databases are unchanged except for §5 amendments.

## 2. Entities by requirement

| FR | Entities |
|---|---|
| FR-002/003 | `cctns.m_state, m_district, m_police_station, m_act, m_section, m_crime_head, m_court`; `t_person, t_fir_registration, t_fir_act_section, t_crime_details, t_fir_person, t_arrest, t_property_seizure, t_final_report, t_court_disposal, t_appeal`; `cctns_truth.generator_run, hotspot, anomaly_station_week, repeat_offender` |
| FR-004/005/006/007 | `kavach.query_log, image_upload, document, document_chunk, eval_question, rehearsal_result` |
| FR-008 | `platform.hierarchy_node, platform.user_posting`; `organization_unit.hierarchy_path` (3 apps); `cctns_scope.station_scope` |
| FR-009 | `cctns_outbox.fir_change` (+ trigger), `kavach.connector_cursor, consumed_event`, `analytics.fir_event` (hypertable), `analytics.fir_current` |
| FR-010/013 | `analytics.hotspot_result, forecast_result, anomaly_result, risk_score`; `kavach.model_version, evaluation_set, evaluation_run, evaluation_metric` |
| FR-011 | `analytics.area_boundary, mv_weekly_counts`; `kavach.alert_rule, alert` |
| FR-012 | `ai_output_type, ai_output_type_audit, ai_output, ai_signoff` (per app DB); link columns `ai_output_id` on `escalation_request`, `legal_mapping`, `classification_result` |
| FR-014 | `kavach.station_strength, recommendation, recommendation_area, recommendation_issue` |

## 3. Key rules and statuses

- **Hierarchy (FR-008).** `platform.hierarchy_node.path` is an `ltree` (`ap.<range>.<district>.<subdivision>.<circle>.<station>`); commissionerates sit at range level with police districts below; state-wide units hang off the state. CP and SP postings attach to district-level nodes (Gate A attempt 2 F-008). Rank ladder for sign-off (`min_rank_level`/`signer_rank_level`): 1 SHO, 2 CI, 3 SDPO/ACP, 4 SP/CP, 5 Range IG/DIG, 6 Addl. DGP, 7 DGP.
- **Postings (AC-008-4).** `user_posting` has effective dates and `is_additional_charge`; an exclusion constraint prevents two overlapping substantive postings. Scope = union of active postings' node paths; claims refresh ≤ 15 min (LLD).
- **Scope enforcement for generated SQL (AC-004-6).** `kavach_query` (non-owner) has SELECT on `cctns` only; RLS policies call `cctns_scope.in_scope(ps_cd)` which matches the transaction-local `kavach.scope` (ltree[]) against `station_scope`. No scope set → no rows. RLS is ENABLEd (not FORCEd) so the simulator's owner can write.
- **Change feed (AC-009-2, AC-009-5).** A BEFORE INSERT/UPDATE trigger bumps `record_version` and writes `cctns_outbox.fir_change` in the same transaction. `change_seq` is the changed-since cursor; the connector stores it in `kavach.connector_cursor` and publishes with key `<fir_id>:<record_version>`; consumers de-duplicate via `kavach.consumed_event`.
- **Analytics.** `fir_event` keeps every version; `fir_current` picks the latest. Dashboard aggregates are a plain materialized view refreshed on a schedule (AIC-001). `geo_precision` ∈ OCCURRENCE / STATION / NONE (§0.6).
- **Sign-off gate (FR-012).** Status on insert is set by trigger from the output type (client value ignored). `ai_signoff` insert trigger enforces pending-only, not expired, signer ≠ requester, signer node is an ancestor of the output node, signer rank ≥ type minimum, and sets `signed_at = now()`. UPDATE/DELETE raise `AI_SIGNOFF_IMMUTABLE`. CHECK `ai_output_type_no_adverse_exemption` makes exempting an adverse type impossible. Issue-to-station requires a `recommendation_issue.signoff_id` FK to a signed row.
- **Model status.** KAVACH analytics models use `kavach.model_version.status` ∈ CANDIDATE / APPROVED / REJECTED / RETIRED. The apps' existing `model_registry.status` (live: DRAFT/TESTING/ACTIVE/DEPRECATED/RETIRED) is not altered.

## 4. Caveat decisions discharged at this stage

- **CAV-004 (document retrieval) → embedded store in `kavach`.** `kavach.document` + `document_chunk` (pgvector HNSW + `tsvector` for hybrid lexical/vector search); embeddings via the gateway's embedding route. Reason: the demo bundle (AC-007-1) must start with one command; reusing the Knowledge/RAG service would pull a second repository's API, worker and its own database into the bundle. The corpus is limited to public documents (`licence NOT NULL`). Trade-off recorded: retrieval logic is duplicated with Generic-RAG-app; revisit when the platform consolidates knowledge services.
- **CAV-006 (boundaries) → `analytics.area_boundary` with provenance columns.** District polygons from Government of India open data (Survey of India / data.gov.in under the Government Open Data Licence – India; exact dataset and licence text to be verified and recorded in `source`/`licence` when loaded). Sub-division, circle and police-station areas are synthetic (Voronoi cells around station points clipped to district polygons), flagged `is_synthetic = true`. India's external boundary is shown as per Survey of India (AC-011-5).

## 5. Amendments to existing schemas (brownfield)

| DB | Change | Compatibility with live schema |
|---|---|---|
| policing_platform | new `platform.hierarchy_node`, `platform.user_posting` | new tables; `platform_user` untouched (live `jurisdiction` JSONB keeps its shape; scope values extended in `packages/authz` code — no DB CHECK exists, introspection l.459-487) |
| dopams | `organization_unit_unit_type_check` replaced by strict superset | live {STATE, ZONE, DISTRICT, POLICE_STATION, UNIT} (introspection l.24) ⊂ new {… + RANGE, COMMISSIONERATE, SUB_DIVISION, CIRCLE, STATEWIDE_UNIT} |
| dopams, forensic, social_media | `organization_unit.hierarchy_path ltree` (nullable) | additive; forensic keeps its `tier_level` CHECK (l.377) |
| dopams | `ai_output_id uuid` on `escalation_request` (l.222), `legal_mapping` (l.189), `classification_result` (l.249) | additive, nullable; existing status CHECKs (escalation PENDING/APPROVED/REJECTED l.241, legal_mapping states) unchanged |
| forensic, social_media | `legal_mapping.ai_output_id uuid` | additive; live CHECKs (l.326-327, l.421-422) unchanged |
| all four | `schema-ai-signoff.sql` | new tables only |

## 6. Migration policy

- Every migration is additive and idempotent (`IF NOT EXISTS`, `DROP … IF EXISTS` before re-adding constraints/triggers). The only constraint replacement (dopams `unit_type`) widens the allowed set.
- New services own numbered migration folders: `apps/cctns-simulator/migrations/`, `apps/kavach-api/migrations/`; `packages/ai-signoff/migrations/` is applied by each app's runner (same mechanism FR-001 adds for `packages/api-core/src/migrations/shared/`).
- No destructive change is planned; any future one needs operator approval (classification escalation rule).

## 7. Assumptions and verification evidence (2026-12-02)

Grounding: all existing tables referenced above were introspected on a fresh database built from the branch's migrations (`live-schema-introspection.txt`, 16 tables).

Executed checks:
- All four DDL files load on their target databases **twice** without error (idempotency). `kavach` on the `deploy/kavach-db` image: extensions postgis 3.7.0, vector 0.8.7, timescaledb 2.32.2 with `timescaledb.license = apache`, 1 hypertable.
- Sign-off gate, 11 cases: adverse exemption rejected by CHECK; client-supplied status overridden (`PENDING_REVIEW`); informational type auto-`INFORMATIONAL`; self sign-off, out-of-scope signer, insufficient rank, short basis, second sign-off rejected; backdated `signed_at` replaced by server time; UPDATE and DELETE rejected.
- CCTNS scope: `kavach_query` sees 0 rows with no scope, only `PS01` FIRs with scope `ap.r1.d01`, both with `ap.r1`; writes and `cctns_truth` access denied.
- Outbox: UPDATE bumps `record_version` and adds one change row; a rolled-back INSERT adds none.

Not yet verified (owner stage): RLS performance at 100k FIRs (Stage 6 LLD FR-004, NFR-1); materialized-view refresh cost (Stage 6 LLD FR-011, NFR-3).
