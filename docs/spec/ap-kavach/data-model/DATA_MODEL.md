# Data model — AP KAVACH Phase 0 + Phase 1

Version 1.2 · 2026-12-02 (remediates Gate B attempt 1 and attempt 2; dispositions in §8 and §9) · Inputs: `docs/spec/ap-kavach/requirements.md` v1.6 (Gate A CONDITIONAL, signed off), live schema introspection `docs/spec/ap-kavach/live-schema-introspection.txt`.

DDL (source of truth for table/column names):

| File | Database | Purpose |
|---|---|---|
| `schema-cctns-sim.sql` | `cctns_sim` (new) | CCTNS simulator: masters, IIF-1…7 transactions, outbox (+ writer `txid`, serialising advisory lock), child-table version bump, data-dictionary comments, OAuth client store `cctns_api.oauth_client`, planted truth, scope + RLS |
| `schema-kavach.sql` | `kavach` (new) | Query service, documents, integration hub, analytics store (+ `fir_accused_event`, `trend_component`, `hotspot_result.params`), `kavach.station_scope`, model registry/evaluation (+ `uat_report`, one RUNNING run per model×set, `complete_evaluation_run()`), alerts, recommendations |
| `schema-ai-signoff.sql` | `kavach`, `dopams`, `forensic`, `social_media` | Universal AI sign-off gate (shipped by `packages/ai-signoff`, migration 001) |
| `schema-ai-signoff-links.sql` | `dopams`, `forensic`, `social_media` | `ai_output_id` link columns, FKs, unique links, consumption ledger `ai_output_use` and gate triggers on the existing approval tables (`packages/ai-signoff` migration 002; common section + per-app section; §11) |
| `schema-kavach-post-signoff.sql` | `kavach` | FKs/guards that depend on the gate (recommendation → output, issue → signed output), view `analytics.v_risk_score_usable` (CAV-B09) |
| `schema-amendments.sql` | `policing_platform`, `dopams`, `forensic`, `social_media` | Hierarchy, postings, superset enum, `hierarchy_path` |
| `schema-roles.sql` | all five | CAV-B05 role/grant bootstrap: groups (`ai_signoff_runtime`, `<app>_runtime`, `kavach_{api,worker,analytics}_runtime`), every LLD grant list, ownership handed to `<app>_migrator`, canonical logins joined to their groups (§13) |
| `verify.sh` | all | Reproducible verification: clean build from repo migrations + these files, twice-load, 233 rule tests |

**Apply order** — app DBs: repo migrations → `schema-amendments.sql` (section) → `schema-ai-signoff.sql` → `schema-ai-signoff-links.sql` (section) → `schema-roles.sql` (gate + domain sections). `kavach`: `packages/api-core/src/migrations/shared/002_connector_dead_letter.sql` and `010_nl_assistant.sql` → `schema-kavach.sql` → `schema-ai-signoff.sql` → `schema-kavach-post-signoff.sql` → `schema-roles.sql` (gate + kavach sections). `shared/001_config_governance.sql` cannot load on kavach (it references the domain apps' `user_account`), so it is not applied there; see §13. `cctns_sim`: `schema-cctns-sim.sql` → `schema-roles.sql` (cctns_sim section). `policing_platform`: repo migrations → `schema-amendments.sql` (platform section).

## 1. Database topology

- **`cctns_sim`** stands in for the external CCTNS. It is a separate database so kavach never joins to it directly except through (a) the connector (events) and (b) the read-only query role `kavach_query` for FR-004. In real mode (b) points at a CCTNS read replica.
- **`kavach`** holds everything KAVACH owns; schema `kavach` for application tables, schema `analytics` for the time-series/GIS store.
- Images: stock PostgreSQL 15 + PostGIS + pgvector (+ ltree) — `deploy/kavach-db/Dockerfile` locally, Google Cloud SQL for PostgreSQL 15 when deployed; no TimescaleDB (§15, AM-CLOUDSQL-NOTSDB). Existing app databases are unchanged except for §5 amendments.

## 2. Entities by requirement

| FR | Entities |
|---|---|
| FR-002/003 | `cctns.m_state, m_district, m_police_station, m_act, m_section, m_crime_head, m_court`; `t_person, t_fir_registration, t_fir_act_section, t_crime_details, t_fir_person, t_arrest, t_property_seizure, t_final_report, t_court_disposal, t_appeal`; `cctns_truth.generator_run, hotspot, anomaly_station_week, repeat_offender` |
| FR-004/005/006/007 | `kavach.query_log, image_upload, document, document_chunk, eval_question, rehearsal_result` |
| FR-008 | `platform.hierarchy_node, platform.user_posting`; `organization_unit.hierarchy_path` (3 apps); `cctns_scope.station_scope` |
| FR-009 | `cctns_outbox.fir_change` (+ trigger), `kavach.connector_cursor, consumed_event`, `analytics.fir_event` (plain table since §15), `analytics.fir_current` |
| FR-010/013 | `analytics.hotspot_result, forecast_result, anomaly_result, risk_score`; `kavach.model_version, evaluation_set, evaluation_run, evaluation_metric` |
| FR-011 | `analytics.area_boundary, mv_weekly_counts`; `kavach.alert_rule, alert` |
| FR-012 | `ai_output_type, ai_output_type_audit, ai_output, ai_signoff` (per app DB); link columns `ai_output_id` on `escalation_request`, `legal_mapping`, `classification_result` |
| FR-014 | `kavach.station_strength, recommendation, recommendation_area, recommendation_issue` |

## 3. Key rules and statuses

- **Hierarchy (FR-008).** `platform.hierarchy_node.path` is an `ltree` (`ap.<range>.<district>.<subdivision>.<circle>.<station>`); commissionerates sit at range level with police districts below; state-wide units hang off the state. CP and SP postings attach to district-level nodes (Gate A attempt 2 F-008). Rank ladder for sign-off (`min_rank_level`/`signer_rank_level`): 1 SHO, 2 CI, 3 SDPO/ACP, 4 SP/CP, 5 Range IG/DIG, 6 Addl. DGP, 7 DGP.
- **Postings (AC-008-4).** `user_posting` has effective dates and `is_additional_charge`; an exclusion constraint prevents two overlapping substantive postings. Scope = union of active postings' node paths; claims refresh ≤ 15 min (LLD).
- **Scope enforcement for generated SQL (AC-004-6).** Scope is not a settable variable. Exact sequence per generated query (Gate B attempt 3 F-003): `BEGIN; SELECT cctns_scope.bind_scope($1); SET TRANSACTION READ ONLY; SET LOCAL statement_timeout = '10s'; SET LOCAL ROLE kavach_query;` → the generated SQL sent as ONE prepared statement via the extended query protocol (which rejects multiple commands, so `RESET ROLE`/`COMMIT` cannot be smuggled in) → `COMMIT`. (`bind_scope` writes, so it must run before `SET TRANSACTION READ ONLY`.) The query service's login (member of `kavach_scope_binder` and `kavach_query`) calls `cctns_scope.bind_scope(paths)` once per transaction; this SECURITY DEFINER function writes `cctns_scope.txn_scope` keyed by `pg_current_xact_id()` and refuses a second bind (`SCOPE_ALREADY_BOUND`). The service then `SET LOCAL ROLE kavach_query` and runs the generated SQL. RLS policies call `in_scope(ps_cd)`, which reads only the row for the current transaction. `kavach_query` cannot call `bind_scope`, cannot read or write the scope tables, has no `EXECUTE` on `set_config`, no `UPDATE` on `pg_settings`, no `TEMPORARY`, so generated SQL cannot widen scope or switch role. No binding → no rows.
- **Change feed (AC-009-2, AC-009-5).** A BEFORE INSERT/UPDATE trigger bumps `record_version` and writes `cctns_outbox.fir_change` in the same transaction. Writes to any child table (IIF-2…7) touch the parent FIR row, so they take the same path (F-011, FR-002 D-9). Each outbox row carries the writer's `txid`, and writers are serialised by `pg_advisory_xact_lock(7300201)` until commit, so `change_seq` order equals commit order and readers stay below the safe watermark (F-010, FR-003 D-5). `change_seq` is the changed-since cursor; the connector stores it in `kavach.connector_cursor` and publishes with key `<fir_id>:<record_version>`; consumers de-duplicate via `kavach.consumed_event`.
- **Analytics.** `fir_event` keeps every version; `fir_current` picks the latest. Dashboard aggregates are a plain materialized view refreshed on a schedule (AIC-001). `geo_precision` ∈ OCCURRENCE / STATION / NONE (§0.6).
- **Sign-off gate (FR-012).**
  - Output types: the six AC-012-1 types are `is_protected`; a BEFORE UPDATE/DELETE trigger rejects any change to their flags (incl. flipping `adverse_capable` and `informational` together) and their deletion (`AI_OUTPUT_TYPE_PROTECTED`). CHECKs forbid adverse+informational and protected-but-not-adverse. Changes are audited with the acting officer (`app.user_id` GUC) and DB role.
  - `ai_output`: status on insert set by trigger from the type (client value ignored). A BEFORE UPDATE/DELETE guard freezes content, forbids deletes, allows status changes only from `PENDING_REVIEW`, and only to the status implied by an existing `ai_signoff` row (or to `EXPIRED` once `expires_at` has passed). A direct `UPDATE … SET status='SIGNED_CONCUR'` fails with `AI_OUTPUT_NO_SIGNOFF`.
  - `ai_signoff`: BEFORE INSERT validates pending, not expired, signer ≠ requester, jurisdiction (output node ⊆ signer node), rank ≥ type minimum, and sets `signed_at = now()`; AFTER INSERT applies the status (so the guard sees the row). UPDATE/DELETE rejected. `UNIQUE (signoff_id, output_id)` is the target of composite FKs.
  - Downstream use: `ai_output_is_usable()` requires status **and** a CONCUR/MODIFY sign-off. `kavach.recommendation_issue` has a composite FK `(signoff_id, output_id)` and a guard requiring `output_id = recommendation.output_id` and `ai_output_is_usable` — issuing against a rejected or another output's sign-off fails.
  - Expiry: `ai_output_expire_due()` is called by each app's scheduler (AC-012-5); no expiry relies on a rolled-back update.
- **Audit (NFR-5).** `kavach.audit_event` (actor, action, resource, scope, outcome, request id), append-only by trigger; existing apps keep their own audit tables.
- **Model status.** KAVACH analytics models use `kavach.model_version.status` ∈ CANDIDATE / APPROVED / REJECTED / RETIRED. The apps' existing `model_registry.status` (live: DRAFT/TESTING/ACTIVE/DEPRECATED/RETIRED) is not altered.

### 3.1 Existing AI-output tables linked to the gate (AC-012-6)

Live review-state CHECKs stay as they are; the app's existing approve/reject action becomes the sign-off submit, and the legacy state is set in the same transaction as the `ai_signoff` insert.

| DB.table (introspected) | Output type | Legacy states (live) | Gate rule |
|---|---|---|---|
| dopams.alert (real escalation path, §11) | ESCALATION | state_id free text (`ESCALATED`) | entry into ESCALATED requires a bound, signed output |
| dopams.escalation_request (unused by code, gap analysis X-05) | ESCALATION | PENDING / APPROVED / REJECTED (CHECK) | APPROVED requires a bound, signed output |
| dopams.legal_mapping | LEGAL_SECTION_SUGGESTION | mapping_source AUTO/MANUAL (CHECK); confirmation flags | AUTO rows get an ai_output; MANUAL rows (officer-entered) need none |
| dopams.classification_result | RISK_FLAG | free-text status | rows that drive alerts/escalation get an ai_output |
| dopams.unocross_draft | DRAFTED_DOCUMENT | DRAFT / PENDING_APPROVAL / APPROVED … (CHECK) | APPROVED requires a usable ai_output |
| dopams LLM report generation (not persisted today) | DRAFTED_DOCUMENT | — | generated drafts stored only as ai_output.payload |
| forensic.legal_mapping | LEGAL_SECTION_SUGGESTION | SUGGESTED / CONFIRMED / REJECTED / PENDING_APPROVAL (CHECK) | CONFIRMED ⇔ signed; REJECTED ⇔ REJECTED |
| forensic.ai_finding | SUSPECT_LINK or RISK_FLAG (by finding_type, LLD) | state_id free text, default UNREVIEWED | any reviewed state requires a sign-off |
| forensic.report | DRAFTED_DOCUMENT (AI-assisted only) | state_id free text | publish requires a usable ai_output when AI-assisted |
| social_media.legal_mapping | LEGAL_SECTION_SUGGESTION | reviewer_status PENDING/APPROVED/REJECTED (CHECK) | APPROVED ⇔ signed |
| social_media.classification_result | RISK_FLAG (when it drives escalation) | review_status AUTO_ACCEPTED / NEEDS_REVIEW / REVIEWED / AUTO_REJECTED (CHECK) | escalation from AUTO_ACCEPTED requires a usable ai_output |
| social_media.report_instance | DRAFTED_DOCUMENT (LLM drafts) | state_id free text | approval requires a usable ai_output |
| social_media.sm_alert (§11) | ESCALATION | state_id free text (`ESCALATED*`), pending_approval | entry into ESCALATED* or a further escalation step requires a bound, signed output |

`dopams.interrogation_report` is officer-authored (not AI output) and is out of scope.

### 3.2 Database roles and ownership (CAV-B05)

| Role | Kind | Privileges |
|---|---|---|
| migration role (deployment-owned, e.g. `kavach_migrator`) | LOGIN | owns all tables, functions and triggers; runs migrations only |
| `cctns_writer` | NOLOGIN, granted to the simulator login | SELECT/INSERT/UPDATE on `cctns`, SELECT/INSERT on `cctns_outbox`; unrestricted RLS policy; may use `set_config` |
| `kavach_query` | NOLOGIN | SELECT on `cctns` filtered by RLS; USAGE on `cctns_scope` (function lookup only) |
| `kavach_scope_binder` | NOLOGIN | EXECUTE `cctns_scope.bind_scope` |
| query-service login (e.g. `kavach_query_svc`) | LOGIN, member of `kavach_query` + `kavach_scope_binder` | nothing directly |
| app runtime roles (kavach-api, dopams-api, …) | LOGIN, not owners | DML on their own tables; no TRUNCATE, TRIGGER, REFERENCES or ALTER; gate tables additionally block TRUNCATE by trigger |

Runtime roles never own tables, so they cannot disable triggers. `verify.sh` exercises the scope rules through a real non-superuser login (`kq_svc`).

## 4. Caveat decisions discharged at this stage

- **CAV-004 (document retrieval) → embedded store in `kavach`.** `kavach.document` + `document_chunk` (pgvector HNSW + `tsvector` for hybrid lexical/vector search); embeddings via the gateway's embedding route. Reason: the demo bundle (AC-007-1) must start with one command; reusing the Knowledge/RAG service would pull a second repository's API, worker and its own database into the bundle. The corpus is limited to public documents (`licence NOT NULL`). Trade-off recorded: retrieval logic is duplicated with Generic-RAG-app; revisit when the platform consolidates knowledge services.
- **CAV-006 (boundaries) → `analytics.area_boundary` with provenance columns.** District polygons were planned from Government of India open data (Survey of India / data.gov.in, GODL-India); **as built (AM-P16-BOUNDARY) they are OpenStreetMap boundaries (ODbL), recorded in `source`/`licence`** (`deploy/kavach-demo/boundaries/`). Sub-division, circle and police-station areas are synthetic (Voronoi cells around station points clipped to district polygons), flagged `is_synthetic = true`. India's external boundary is shown as per Survey of India (AC-011-5) — not yet verified: the basemap is cut to the AP box, and the Survey of India review is kit 4 (AT-FR011-15). Until it passes, the map caption says the depiction is not yet verified.

## 5. Amendments to existing schemas (brownfield)

| DB | Change | Compatibility with live schema |
|---|---|---|
| policing_platform | new `platform.hierarchy_node`, `platform.user_posting` | new tables; `platform_user` untouched (live `jurisdiction` JSONB keeps its shape; scope values extended in `packages/authz` code — no DB CHECK exists, introspection l.459-487) |
| dopams, social_media | `legal_mapping_mapping_source_check` replaced by strict superset {AUTO, MANUAL} ⊂ {AUTO, MANUAL, RULE_ENGINE} (CAV-C03b; the rule engine already writes RULE_ENGINE and failed the live CHECK) | widening only |
| dopams | `alert` + `escalated_from_unit_id, escalation_level, escalation_reason, pending_approval, approval_requested_by/at, approved_by/at` (CAV-C03c, modelled on social_media `051_tiered_access.sql:28-36`) | additive, nullable/defaulted; used by `routes/escalation.routes.ts`, which failed without them |
| social_media | `sm_alert.escalation_source` (AI/SLA/OFFICER, NULL = AI) in `schema-ai-signoff-links.sql` (CAV-C03a) | additive, nullable |
| dopams | `organization_unit_unit_type_check` replaced by strict superset | live {STATE, ZONE, DISTRICT, POLICE_STATION, UNIT} (introspection l.24) ⊂ new {… + RANGE, COMMISSIONERATE, SUB_DIVISION, CIRCLE, STATEWIDE_UNIT} |
| dopams, forensic, social_media | `organization_unit.hierarchy_path ltree` (nullable) | additive; social_media keeps its `tier_level` CHECK (introspection l.377); forensic has no unit-type column |
| dopams, forensic, social_media | `ai_output_id uuid` + FK → `ai_output` on the tables in §3.1 (`schema-ai-signoff-links.sql`) | additive, nullable; live CHECKs unchanged |
| all four | `schema-ai-signoff.sql` | new tables only |

## 6. Migration policy


- Every migration is additive and idempotent (`IF NOT EXISTS`, `DROP … IF EXISTS` before re-adding constraints/triggers). The only constraint replacement (dopams `unit_type`) widens the allowed set.
- New services own numbered migration folders: `apps/cctns-simulator/migrations/`, `apps/kavach-api/migrations/`; `packages/ai-signoff/migrations/` is applied by each app's runner (same mechanism FR-001 adds for `packages/api-core/src/migrations/shared/`).
- No destructive change is planned; any future one needs operator approval (classification escalation rule).

## 7. Assumptions and verification evidence (2026-12-02)

Grounding: every existing table referenced above was introspected on a fresh database built from the branch's migrations: 16 tables in `live-schema-introspection.txt` and the 5 tables linked by `schema-ai-signoff-links.sql` (`dopams.unocross_draft`, `forensic.ai_finding`, `forensic.report`, `social_media.classification_result`, `social_media.report_instance`) in `live-schema-introspection-links.txt`, regenerated by every `verify.sh` run.

Executed check (2026-12-02): `docs/spec/ap-kavach/data-model/verify.sh` — builds two fresh containers from `deploy/kavach-db`, runs the repo migrations, applies every artefact file **twice** in the documented order, then runs the rule tests. Result (two consecutive clean runs): **72 passed, 0 failed**; after the CAV-B08 redesign (§11) and the Telugu basis probe: **135 passed, 0 failed**; after CAV-C03: **152 passed, 0 failed**. Covers everything below plus the attempt-2 regressions (§9) and the CAV-B08 probes (§11). Original coverage: protected types (flag flip, unprotect, delete), client status ignored, direct status flip without sign-off, payload edit, delete, usability, self / out-of-scope / low-rank sign-off, backdating, second sign-off, sign-off update, post-final status change, issue against rejected sign-off and against another output's sign-off, expiry (sign after expiry, sweep), audit append-only, link FKs per app (5/3/4 after §11), CCTNS scope (none → 0 rows, district → 1 row), denied writes and truth access, outbox rollback. Extensions on the image: postgis 3.7.0, vector 0.8.7, timescaledb 2.32.2 with `timescaledb.license = apache`.

Not yet verified (owner stage): RLS performance at 100k FIRs (Stage 6 LLD FR-004, NFR-1); materialized-view refresh cost (Stage 6 LLD FR-011, NFR-3).

## 8. Gate B attempt 1 — conditional and info findings: dispositions

| Finding | Disposition |
|---|---|
| F-008 signer rank/node trusted from client; audit user | API derives rank/node from the signer's active `platform.user_posting` (LLD FR-012, caveat CAV-B03); audit now records `app_user_id` from `app.user_id` GUC (done) |
| F-009 expiry rolled back | fixed: trigger no longer updates before raising; `ai_output_expire_due()` sweep (tested) |
| F-010 bigserial cursor can skip late commits | LLD FR-009 (CAV-B03): read only below a safe watermark (`pg_snapshot_xmin`/xid8 on outbox rows) plus re-scan window and key de-dup; concurrent-commit test |
| F-011 child-table changes emit no event | LLD FR-009 (CAV-B03): child-table writes bump the parent FIR row (`record_version`), so one outbox path |
| F-012 `set_config` callable from generated SQL | LLD FR-004 (CAV-B03): function allow-list in the SQL validator rejects `set_config`, `current_setting` and admin functions; added to the AC-004-7 scope-escape set |
| F-013 org-unit → hierarchy mapping, federated queue | Stage 3 architecture §4 flow 6 + LLD (CAV-B04): mapping table seeded from the AP hierarchy; backfill is a data-repair migration touching only the new nullable column |
| F-014 KPI facts not in analytics store | LLD FR-011 with CAV-002: add `fir_status_cd`, final-report and arrest facts to `fir_event` (additive) |
| F-015 unenforced relationships | fixed: FKs from result tables to `kavach.model_version`, `risk_score.output_id` → `ai_output`; alert acknowledgement is node-level by design (one acknowledgement closes the alert for the node) |
| F-016 citation | fixed (§5) |
| F-017 indexes | fixed: `alert_rule(node_path)`, `risk_score(node_path)`, `recommendation(district_path, shift_date)`, `ai_signoff(signer_user_id)` |
| F-018 district derivation in MV | LLD FR-011: derive district from `platform.hierarchy_node.level`, not path depth |
| F-019 role_template, in-progress run | fixed: `role_template` CHECK; `evaluation_run.passed` nullable while running; fixture schema modelled in Stage 7 |
| CAV-B01 boundary dataset licence | Stage 6: record exact dataset and licence before loading |
| CAV-B02 RLS / MV performance | Stage 6 sizing |

## 9. Gate B attempt 2 — dispositions

| Finding | Fix | Test in `verify.sh` |
|---|---|---|
| F-001 rename-and-recreate a protected type | guard blocks `output_type` change for protected rows; CHECK `ai_output_type_reserved_names` pins the six names to `is_protected` | rename; reserved name re-created as informational |
| F-002 one sign-off reused / recommendations editable | `recommendation.output_id` UNIQUE; insert guard requires a pending `PATROL_RECOMMENDATION` covering the district with equal expiry; recommendation, allocation and issue rows immutable (allocation insertable only while pending); TRUNCATE blocked | wrong type; out-of-node district; expiry mismatch; second recommendation; update; area after sign-off; allocation edit; delete issue |
| F-003 generated SQL rewrites scope via `set_config` | scope moved to `txn_scope` written only by `bind_scope()`; `set_config` EXECUTE and `pg_settings` UPDATE revoked from PUBLIC; TEMPORARY revoked; role model §3.2 | CTE `set_config`; role switch via `set_config` and via `pg_settings`; re-bind as query role; widen after bind; temp table — all as non-superuser login |
| F-004 legacy approvals not tied to a signed output | per-table BEFORE INSERT/UPDATE triggers (`trg_gate`) call `ai_gate_require()` on entry into approved/confirmed/published/reviewed states for AI-originated rows; `ai_assisted` flag added to forensic `report` and social_media `report_instance` | one probe per app; human classification not gated |
| F-005 five tables not introspected | `live-schema-introspection-links.txt` | regenerated each run |
| F-006 TRUNCATE bypass, ownership | BEFORE TRUNCATE triggers on `ai_output_type`, `ai_output`, `ai_signoff`, `ai_output_type_audit`, `kavach.audit_event`, recommendation tables; role model §3.2 | truncate type / sign-off (kavach and dopams) / audit |
| F-007 patrol outputs without expiry | `ai_output_type.requires_expiry` (true for PATROL_RECOMMENDATION); insert trigger rejects NULL `expires_at`; recommendation guard requires equal expiry | patrol output without expiry; expiry mismatch |
| F-008 id normalisation, punctuation basis | ids lower-cased and trimmed in triggers; basis needs two words of ≥ 3 letters | case/space self sign-off; punctuation basis |
| F-009 area path, hierarchy path | CHECK `alert_rule_area_within_node`; trigger `trg_hierarchy_node_path` | area outside node; path not under parent |
| F-010 fairness report home | `kavach.fairness_metric` (district, gender) | — |
| F-011 manifest artefacts, regression tests | manifest updated; tests above | — |
| F-012 data-repair discipline for org-unit backfill | applies at implementation (Stage 6 LLD) | — |

Legacy behaviour note: after `schema-ai-signoff-links.sql` the existing approve/confirm/publish actions in DOPAMS, Forensic and Social Media fail unless the app links a signed output, so that migration ships together with the FR-012 application changes (LLD FR-012).

## 10. Gate B sign-off (attempt 3, CONDITIONAL by operator decision 2026-12-02)

The KAVACH-owned model passed adversarial review. The operator chose to sign off with caveats rather than run a fourth attempt:

| Caveat | Content | Discharge |
|---|---|---|
| CAV-B08 | Gate enforcement on the existing apps' approval tables (attempt 3 F-001, F-002): one signed output per approved row bound by `subject_ref = '<table>:<pk>'` and the row's unit; one-way origin markers (no AUTO→MANUAL, LLM/SYSTEM→human, ai_assisted true→false; NULL treated as AI); every approval column watched (forensic `confirmed`, dopams `confirmed`/`reviewer_status`); triggers on dopams `classification_result` and on the REAL escalation path (`alert.pending_approval` per gap analysis, not `escalation_request`). **Exit check:** the LLD FR-012 design is re-probed with the attempt-2/3 vectors in `verify.sh` before any FR-012 code is built. | Stage 6 (LLD FR-012) |
| CAV-B05 (reopened) | Role/grant migrations for kavach and each app DB (migrator owns, runtime DML-only, no ALTER/TRIGGER), deploy URLs switched to runtime logins, gate probes run as the runtime login incl. `ALTER TABLE … DISABLE TRIGGER` denied | Stage 6 (LLD FR-012/FR-015) |
| CAV-B06 | `fixture_cctns_alt` alternate schema for AC-007-2 | Stage 7 |
| CAV-B07 | Read-only ordering and single-statement execution tested in `verify.sh` and implemented in the query service | Stage 6 (LLD FR-004) |
| CAV-B09 | `analytics.risk_score` served only through a view filtered by `ai_output_is_usable()` (or output raised in the same transaction) | Stage 6 (LLD FR-010/FR-012) |
| CAV-B10 | Issue guard rejects issuing after `expires_at`; hierarchy parent-level check; `COMMENT ON` for the data dictionary; OAuth2 client store, app_registry seed, rehearsal run header | Stage 6 LLDs (FR-014, FR-008, FR-002/003, FR-007) |
| CAV-B11 | `verify.sh` regenerates `live-schema-introspection-links.txt` (intended); EXPLAIN row-estimate side channel for kavach_query accepted (no row data) | accepted |

## 11. Legacy approval enforcement (CAV-B08, 2026-12-02)

`schema-ai-signoff-links.sql` was redesigned against the real write paths in the three apps (traced file:line in `docs/spec/ap-kavach/lld/FR-012-legacy-enforcement.md` §2). One shared function `ai_gate_enforce()` (SECURITY DEFINER, owned by the migration role) is called by a `trg_gate` BEFORE INSERT/UPDATE trigger on every table below; each table only supplies its predicates.

| Rule | Mechanism | Error |
|---|---|---|
| R1 one signed output approves exactly one row | `ai_output.subject_ref` must equal `'<table>:<pk>'` whenever the link is set and at approval; partial UNIQUE index on each `ai_output_id`; every approval event inserts into append-only `ai_output_use (output_id PK)` — reuse allowed only for the same row in the same transaction | `AI_GATE_SUBJECT_MISMATCH`, `AI_GATE_OUTPUT_CONSUMED` |
| R2 bound to the row's unit | every unit path of the row (`organization_unit.hierarchy_path`) must be `<@ ai_output.node_path`; unknown/unmapped unit → output must be at the state node (`nlevel = 1`) | `AI_GATE_UNIT_MISMATCH` |
| R3 origin one-way, NULL = AI | AI(OLD) ∧ ¬AI(NEW) rejected; a linked row is AI; `report.ai_assisted` / `report_instance.ai_assisted` forced true when linked | `AI_GATE_ORIGIN_ONE_WAY` |
| R4 every approval column watched | approval event = row becomes approved (state, flag or stamp) or an approval stamp is re-set on an approved row | `AI_GATE_SIGNOFF_REQUIRED` |
| R5 link frozen after approval | link change on an approved row rejected unless the same statement is a new gated approval event; a swap in that statement is always checked against the NEW output (signed, subject, unit, unconsumed), and clearing it fails | `AI_GATE_LINK_FROZEN`, `AI_GATE_SIGNOFF_REQUIRED` |

| DB.table | Type(s) | AI-originated when | Approved when | Approval event also on (stamps) | Unit |
|---|---|---|---|---|---|
| dopams.alert | ESCALATION | always (no source marker) | `state_id LIKE 'ESCALATED%'` | unit moved, or `escalation_level` raised with `pending_approval` false (columns added by `schema-amendments.sql`, CAV-C03c) | `unit_id` |
| dopams.escalation_request | ESCALATION | always | `status = 'APPROVED'` | — | `unit_id`, else the alert's |
| dopams.legal_mapping | LEGAL_SECTION_SUGGESTION | `mapping_source` ≠ `'MANUAL'` (NULL/AUTO/RULE_ENGINE — RULE_ENGINE admitted by the widened CHECK, CAV-C03b) or linked | `confirmed` ∨ `reviewer_status = 'APPROVED'` | `confirmed_by`, `confirmed_at` | entity (alert/lead/case/subject) |
| dopams.unocross_draft | DRAFTED_DOCUMENT | always (template-generated) | `state_id = 'APPROVED'` ∨ `approved_by`/`approved_at` set | `approved_by`, `approved_at` | every `linked_subjects` unit |
| dopams.classification_result | RISK_FLAG | `classified_by` NULL/`'SYSTEM'` or linked | never (no approval path; see below) | — | — |
| forensic.legal_mapping | LEGAL_SECTION_SUGGESTION | `mapping_source` ≠ `'MANUAL'` or linked | `confirmed` ∨ `state_id = 'CONFIRMED'` ∨ `approved_by` set | `confirmed_by/at`, `approved_by/at` | case / finding's case |
| forensic.ai_finding | SUSPECT_LINK, RISK_FLAG | always (`analysis_source` defaults to MANUAL, never written: not trusted) | `state_id IN ('CONFIRMED','ESCALATED')` | — | case |
| forensic.report | DRAFTED_DOCUMENT | `ai_assisted` (derived from link, one-way) | `state_id IN ('APPROVED','PUBLISHED')` ∨ `approved_by/approved_at/published_at` set | entry into APPROVED/PUBLISHED from another state; `approved_by`, `approved_at` (not `published_at`). Re-approval after NEW_VERSION_PUB swaps the link in the re-stamping statement (Gate C att. 3 F-002) | case |
| social_media.legal_mapping | LEGAL_SECTION_SUGGESTION | `mapping_source` ≠ `'MANUAL'` (incl. RULE_ENGINE, CAV-C03b) or linked | `confirmed` ∨ `reviewer_status = 'APPROVED'` | `confirmed_by`, `confirmed_at` | sm_alert / case |
| social_media.classification_result | RISK_FLAG | `classified_by_llm` not false ∨ `classified_by` NULL/`'SYSTEM'` ∨ linked | `review_status = 'REVIEWED'` | — | entity (content/actor → state) |
| social_media.report_instance | DRAFTED_DOCUMENT | `ai_assisted` (derived, one-way) | `state_id IN ('APPROVED','EXPORTED')` ∨ `approved_by`/`exported_at` set | entry into APPROVED/EXPORTED from another state; `approved_by` (not `exported_at`, re-stamped per export) | `unit_id`, else case |
| social_media.sm_alert | ESCALATION | `escalation_source` NULL or `'AI'` (CAV-C03a; `'SLA'`/`'OFFICER'` escalations are not AI outputs and are not gated; while an escalation is open — pending or ESCALATED* — an AI source cannot be relabelled) | `state_id LIKE 'ESCALATED%'` | unit moved, or `escalation_level` raised with `pending_approval` false | `unit_id` |

Not gated (non-adverse): rejections, false-positive marking, `NEEDS_REVIEW`, escalation *requests*. The attempt-2 trigger on `ai_finding` gated every non-UNREVIEWED state, which made FALSE_POSITIVE impossible (a REJECT sign-off is never usable); now only CONFIRMED/ESCALATED are gated.

**dopams.classification_result — no approval trigger, by evidence:** no DOPAMS code writes a review/approval state on it (`review_status` default PENDING, never written); its readers are triage only — severity/priority_queue recalculation (`apps/dopams-api/src/routes/alert.routes.ts:411-431`), queue routing (`queue-routing.routes.ts:165-192`) — and rule inputs to AI legal-mapping suggestions (`services/legal-rule-evaluator.ts:166-171`). The adverse actions it can feed (escalation, legal-section confirmation) are gated on `alert` and `legal_mapping`. It still gets origin one-way and link binding.

Evidence: `verify.sh` 2026-12-02, 61 CAV-B08 probes (every attempt-3 vector + happy paths per app) — **135 passed, 0 failed** on two consecutive clean runs; after CAV-C03 (17 more probes: AI→SLA/OFFICER relabel refused, SLA/OFFICER escalations not gated, RULE_ENGINE gated, DOPAMS D-1/D-2/D-3 escalation path with the new columns) — **152 passed, 0 failed** on two consecutive clean runs. Existing tests unchanged except the link-FK counts (dopams 4→5, social_media 3→4: the new `alert` / `sm_alert` links). Residual items and app changes: LLD `FR-012-legacy-enforcement.md`.

## 12. Gate C attempt 3 amendments (2026-12-02)

| Item | Change | File |
|---|---|---|
| F-002 re-approval of an approved-stamped row | The approval event also fires on state *entry* into an approved state (forensic `report`, `report_instance`, `unocross_draft`, forensic `legal_mapping`). `published_at` is no longer a stamp, so PUBLISH after approval is not a new approval. A link swap carried by a re-approval is fully checked even on non-AI-sourced rows. Of the gated tables, only forensic `report` (NEW_VERSION_PUB) un-approves while keeping its stamps. | `schema-ai-signoff-links.sql` |
| FR-002 D-9 / F-011 | `cctns_outbox.bump_fir_from_child()` + `trg_bump_fir` on the 8 child tables; `cctns.bulk_load = 'on'` skips it for the generator's bulk load | `schema-cctns-sim.sql` |
| FR-002 §3.4 / AC-002-2 / CAV-B10 | `COMMENT ON` every table and column of schema `cctns` (data dictionary) | `schema-cctns-sim.sql` |
| FR-003 D-5 / F-010 | `fir_change.txid xid8` + index; `record_fir_change()` takes `pg_advisory_xact_lock(7300201)` | `schema-cctns-sim.sql` |
| FR-003 D-3 / CAV-B10 | `cctns_api.oauth_client` (scrypt hash, scope allow-list); `kavach_query`/`kavach_eval` have no access | `schema-cctns-sim.sql` |
| FR-009 D-9.2 | `kavach.station_scope (ps_cd, node_path, district_path, source, loaded_at)`, CHECK node within district | `schema-kavach.sql` |
| FR-010 D-5, D-11, A-6 | `analytics.fir_accused_event` (plain table since §15) + view `fir_accused_current`; `hotspot_result.params jsonb NOT NULL DEFAULT '{}'` + lookup index; `analytics.trend_component` | `schema-kavach.sql` |
| FR-010 §3.2 / CAV-B09 | view `analytics.v_risk_score_usable` (needs `ai_output_is_usable`, hence post-signoff) + `ix_risk_score_output` | `schema-kavach-post-signoff.sql` |
| FR-013 D-2/D-3/D-4 | `evaluation_run.uat_report jsonb`; `ux_eval_run_running` (one RUNNING run per model × set); `kavach.complete_evaluation_run()` (T-ER-01, T-MV-01…05) | `schema-kavach.sql` |

**Migration mapping.** The data-model files are the source of truth. FR-002/003/009/010/013 name separate app migrations (`cctns-simulator` 002–005, `kavach-api` 009/010/013) with the same statements. All are idempotent, so applying both the file copy (`001`) and the numbered files is harmless. Because FR-002 requires `001` to be a byte-identical copy of `schema-cctns-sim.sql`, `001` now already contains 002–005; those numbered files become no-ops, or are dropped by the FR-002/FR-003 build.

Evidence: `verify.sh` — 34 new probes (15 F-002 re-approval/SLA-swap, 9 simulator, 10 kavach), **186 passed, 0 failed** on two consecutive clean runs.

## 13. LLD FR-004…FR-016 data-model amendments and CAV-B05 roles (2026-12-02)

| LLD item | Change | File |
|---|---|---|
| FR-004 A-7, A-8 | `model_prediction_log.prompt_version`, `input_sha256` (kavach; api-core `shared/011` carries the same for app DBs); `ix_query_log_user_time_id` | `schema-kavach.sql` |
| FR-005 A-1, A-2 | `evaluation_metric.metric` CHECK + `ROUTE_ACCURACY` (strict superset); `eval_question.expected_route` (SQL/DOCS/BOTH) | `schema-kavach.sql` |
| FR-006 A-1 | `image_upload.uploader_scope_paths ltree[]` (uploader postings at upload) + indexes | `schema-kavach.sql` |
| FR-007 A-1 | `kavach.rehearsal_run` header; `rehearsal_result` `answer_text`, `detail`, `presentation_scored_by/at`, FK to the run | `schema-kavach.sql` |
| FR-008 §3.2, §10.1 | `platform.hierarchy_node_parent_level_fn` + trigger (level must fit the parent's level); gist index on `organization_unit.hierarchy_path` in forensic and social_media | `schema-amendments.sql` |
| FR-011 A-7 | `fir_event` KPI/grid columns; `kavach.hierarchy_node_ref`; MVs `mv_fir_kpi`, `mv_weekly_node_counts` (IST Monday weeks per station × head); `mv_refresh_log`; `refresh_kpi_views()`, `refresh_weekly_counts()` (SECURITY DEFINER, owner = migrator); alert indexes | `schema-kavach.sql` |
| FR-012 §3.2, §3.3; FR-015 WP-6 | roles and grants (CAV-B05): see below | `schema-roles.sql` |
| FR-014 A-3, D-15 | issue refused after `expires_at` (end of shift) in `recommendation_issue_guard_fn`; three lookup indexes; scheduler grants (A-7) | `schema-kavach-post-signoff.sql`, `schema-kavach.sql`, `schema-roles.sql` |

**Roles (operator/coordinator decision 2026-12-02).** Per database:
- **Owner:** `<app>_migrator` owns every non-extension object.
- **DML-only runtime logins:** `<app>_api` and `<app>_worker`, joined to a NOLOGIN group: `<app>_runtime` for domain apps; `kavach_api_runtime` / `kavach_worker_runtime` for kavach, plus `kavach_analytics` → `kavach_analytics_runtime`.
- **cctns_sim groups:** `cctns_writer` → `cctns_sim_api` / `cctns_sim_worker`; `kavach_query` + `kavach_scope_binder` → `kavach_api`; `kavach_eval` → `kavach_analytics`.
- **Never granted to runtime groups:** TRUNCATE, TRIGGER, REFERENCES or ownership.
- **Gate tables:** reached only through `ai_signoff_runtime`, which has no privilege on `ai_output_use`.
- **Ledger writer:** `ai_gate_enforce` is executable by `ai_signoff_runtime` (trg_gate functions call it as the caller) and refuses a direct call (`pg_trigger_depth() = 0`).
- **Audit tables:** append-only for the runtime.
- **Risk scores (CAV-B09):** `kavach_api` reads them only through `analytics.v_risk_score_usable`.

The bug the role probes surfaced: before this change, `ai_gate_enforce` was revoked from PUBLIC, so every gated UPDATE by a non-superuser runtime login would have failed with "permission denied".

**Not applied / open:**
1. `shared/001_config_governance.sql` cannot load on the kavach DB (it references `user_account`). Owner: LLD FR-001/FR-004 runner.
2. The domain apps have no `*_WORKER_DATABASE_URL` in the env-contract, although `<app>_worker` logins exist.
3. The `KAVACH_DATABASE_URL` example still names `kavach_app`.
4. `martin_rt` / `martin_ro` (tile server) is outside the canonical scheme.
5. FR-011's dashboard MVs cannot carry row-level security. Scope is the API's `node_path <@ ANY(scope)` filter; `verify.sh` checks that the MVs carry station paths so that filter returns only in-scope rows.

Evidence: `verify.sh` — 47 new probes, the role/grant ones run as the canonical logins. They cover: DISABLE TRIGGER and TRUNCATE denied (dopams, forensic, social_media, kavach, cctns_sim); risk_score base table unreadable by `kavach_api`; plan issue after shift end refused; a gate end-to-end as runtime logins; the `report_instance` link swap outside an approval refused; the in-scope view reads. **233 passed, 0 failed** on two consecutive clean runs.


## 14. PPB-002 shared auth state (AM-PPB002, 2026-12-06)

Before this change kavach-api held its logout deny-list and its rate-limit counters in process memory, so it could run only one api replica. They now live in each service's own database. No Redis or other new infrastructure is added.

| Object | Database | DDL | Purpose |
|---|---|---|---|
| `kavach.session_revocation` (`jti` PK, `expires_at`, `revoked_at`; index on `expires_at`) | kavach | `apps/kavach-api/migrations/015_shared_auth_state_ppb002.sql` | Logout deny-list. One row per revoked session, kept until the session's own expiry (≤ 15 min). One primary-key lookup per authenticated request, with no in-process cache. Expired rows are purged opportunistically. |
| `kavach.rate_limit_counter` (`key` PK, `hits`, `reset_at`; index on `reset_at`), UNLOGGED | kavach | same migration 015 | Counters for every kavach-api `@fastify/rate-limit` limiter (api-core `createPgRateLimitStore`). |
| `ai_signoff_rate_limit` (same shape), UNLOGGED | dopams, forensic, social_media | `packages/ai-signoff/migrations/004_signoff_rate_limit.sql` | Sign-off route limiter counters (P11 security review S4). |

**Grants.**
- The two kavach tables: `kavach_api_runtime` only, with SELECT, INSERT, UPDATE and DELETE. This is in the `schema-roles.sql` "kavach runtime" section, which equals `migrations-grants/grants.sql`. It is guarded with `to_regclass`, so the file still loads on a database built from the artefacts alone.
- `ai_signoff_rate_limit`: `ai_signoff_signer` only, which means the API logins only. The grant is in migration 004.
- The worker and analytics logins get nothing.

**Why UNLOGGED.** The counters need no crash durability: a crash resets them, as restarting the in-process limiter did. UNLOGGED also keeps the write on every request off the WAL. The deny-list stays logged.

**Migrations.** Both are forward-only and idempotent. `schema-kavach.sql` is unchanged, so `001_kavach_schema.sql` stays a byte copy of it.

## 15. AM-CLOUDSQL-NOTSDB — stock PostgreSQL 15, no TimescaleDB (2026-12-08)

Operator decision (2026-12-08): deploy on Cloud Run + Cloud SQL for PostgreSQL 15, which offers `postgis`, `vector`, `ltree` but no `timescaledb` and no true superuser. Only Apache-2 TimescaleDB features had been used; none of TSL. Changes, made in place in `schema-kavach.sql` (= `apps/kavach-api/migrations/001_kavach_schema.sql`) and `010_analytics_fr010.sql` because no KAVACH database had been deployed persistently (the runner tracks filenames only — rebuild any local database built earlier):

| Object | Before | After |
|---|---|---|
| extensions (`kavach`) | ltree, postgis, vector, timescaledb | ltree, postgis, vector |
| `analytics.fir_event` | hypertable on `registered_at_utc`; PK `(fir_id, record_version, registered_at_utc)` | plain table; PK `(fir_id, record_version)`; `ix_fir_event_time (registered_at_utc DESC)` |
| `analytics.fir_accused_event` | hypertable; PK `(fir_id, record_version, person_ref, registered_at_utc)` | plain table; PK `(fir_id, record_version, person_ref)`; `ix_fir_accused_time (registered_at_utc DESC)` |
| `analytics.mv_weekly_counts.week_start` | `time_bucket('7 days', registered_at_utc)` | `date_bin('7 days', registered_at_utc, TIMESTAMPTZ '2000-01-03 00:00:00+00')` — identical (647 080 instants, 3 session zones, 0 differences vs TimescaleDB 2.29.2) |

The registered-at column was in both keys only because a hypertable's unique indexes must contain the partition column; the natural keys are stricter (the same FIR version can no longer be stored twice under two timestamps). The FR-009 consumer's `ON CONFLICT (fir_id, record_version)` follows. Rationale and the Cloud SQL bootstrap note: `architecture.md` §11.

