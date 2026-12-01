# FR-012 (part): Gate enforcement on the existing apps' approval paths — CAV-B08
*Tier: 3 | LLD Version: 1 | Source: `docs/spec/ap-kavach/requirements.md` FR-012 (AC-012-1..6), §0.6 row "server timestamp, no bypass or backdating"*

Tier 3 because the work spans 12 tables in three databases, adds a state rule to each existing approval flow, and needs transactions that cross the shared gate and the legacy row.

## Metadata
```yaml
source_fr: [FR-012]
discharges_caveat: CAV-B08 (Gate B attempt 3 F-001, F-002)
depends_on:
  - data_model.schema-ai-signoff.sql            # ai_output, ai_signoff, ai_output_is_usable, ai_gate_no_truncate_fn
  - data_model.schema-ai-signoff-links.sql      # this design (migration 002)
  - data_model.schema-amendments.sql            # organization_unit.hierarchy_path
  - data_model.DATA_MODEL.md#11
  - contracts.shared-utilities.SU-AI-SIGNOFF    # raiseOutput, signOff(applyLegacyState), assertUsable
  - contracts.shared-utilities.SU-DB-ERROR-MAPPER
  - contracts.api.openapi./api/v1/ai-outputs/{outputId}/signoff
  - contracts.error-taxonomy (amendment required, §8)
  - ux.handoff SCR-015, SCR-017, Q-002, Q-009
last_updated: 2026-12-02
version: 1
```

## 1. Summary

Today the DOPAMS, Forensic and Social Media APIs approve, confirm, escalate and publish AI outputs with plain UPDATEs. There is no basis, no signer ≠ requester check and no jurisdiction or rank check (gap analysis C-06, X-05). This design moves the rule into the database. On the 12 approval tables, a row that is AI-originated can only become approved when it is linked to an `ai_output` that meets all three conditions below. The app must raise that output, link it, sign it and approve the row in one transaction.

- **Its own output:** the output's `subject_ref` is `'<table>:<pk>'` for that row.
- **Signed:** a CONCUR or MODIFY sign-off.
- **Unused:** the output has not already approved anything.

The rules also stop four ways around the gate. Origin markers cannot be relabelled from AI to officer. The link cannot be cleared or swapped after approval. Every approval column is watched. The output must cover the row's unit.

This document does **not** change application code. §5 lists the code changes the FR-012 build must make.

## 2. Real code paths (traced 2026-12-02)

"Works today" was checked against a database built from the branch migrations (`\d` evidence in §9).

### 2.1 DOPAMS (`apps/dopams-api/src`)

| # | Path | Writes | Output type | Works today? |
|---|---|---|---|---|
| D-1 | `routes/escalation.routes.ts:42-47` POST `/alerts/:id/escalate` | `alert.pending_approval=TRUE, escalation_reason, approval_requested_by/at` | ESCALATION (request) | **No.** `alert` has none of these columns (no migration adds them; `048_escalation_levels.sql` touches `notification_rule`), so the route returns 500. |
| D-2 | `routes/escalation.routes.ts:72-78` POST `/alerts/:id/escalation/approve` (UI: `dopams-ui/src/views/EscalationQueue.tsx:84`) | `pending_approval=FALSE, state_id='ESCALATED', escalation_level+1, approved_by/at` | ESCALATION | **No** (same missing columns) |
| D-3 | `routes/escalation.routes.ts:104-107` POST `/alerts/:id/escalation/reject` | `pending_approval=FALSE, approved_by/at` | — (reject) | **No** |
| D-4 | `routes/alert.routes.ts:271-279` POST `/alerts/:id/actions` `ESCALATE` | `severity` up, `assigned_to`, `state_id='ESCALATED'` | ESCALATION | yes: **the working escalation path** |
| D-5 | `routes/alert.routes.ts:105` POST `/alerts/:id/transition` → `workflow-bridge/storage-adapter.ts:35` (`dopams_alert.json:16` ESCALATE, `:21` AUTO_ESCALATE system); `sla-scheduler.ts:3-9` fires system transitions | `alert.state_id='ESCALATED'` | ESCALATION | yes |
| D-6 | `services/auto-escalation.ts:38-46, 91-103` | as D-1/D-2 plus `unit_id` moved to the parent unit | ESCALATION | dead: never imported |
| D-7 | `routes/legal.routes.ts:104-108` PATCH `/legal/mappings/:id/confirm` → `services/legal-mapper.ts:79-86` | `legal_mapping.confirmed=true, confirmed_by, confirmed_at` (any authenticated user) | LEGAL_SECTION_SUGGESTION | yes |
| D-8 | `routes/legal.routes.ts:518-536` PATCH `/legal/mappings/:id/review` → `legal-mapper.ts:112-135` | `confirmed=true, confirmed_by/at, review_status, review_reason, reviewed_by/at` | LEGAL_SECTION_SUGGESTION | **No.** `review_status`/`review_reason` do not exist (live column is `reviewer_status`), so the route returns 500. `getPendingMappings` (`:97-110`) is broken the same way. |
| D-9 | `routes/legal.routes.ts:118-138` POST `/legal/mappings` → `legal-mapper.ts:88-95` | INSERT `mapping_source='MANUAL', confirmed=true` | officer-authored | yes |
| D-10 | `legal-mapper.ts:56-59` (`/legal/map`) | INSERT `mapping_source='AUTO'` | LEGAL_SECTION_SUGGESTION (raise) | yes |
| D-11 | `services/legal-rule-evaluator.ts:278-283` | INSERT `mapping_source='RULE_ENGINE', reviewer_status='PENDING'` | LEGAL_SECTION_SUGGESTION (raise) | **No.** It violates `legal_mapping_mapping_source_check` (AUTO/MANUAL). |
| D-12 | `routes/unocross.routes.ts:405-409` create, `:492` submit, `:544-548` approve, `:551-553` reject | `unocross_draft.state_id='APPROVED', approved_by, approved_at` | DRAFTED_DOCUMENT (template-generated) | yes |
| D-13 | `services/classifier.ts:78` insert, `:105` analyst override | `classification_result` category/risk, `analyst_override` | RISK_FLAG | yes. No approval state; readers are triage only (DATA_MODEL §11) |
| D-14 | `routes/report-generate.routes.ts:206-239` LLM draft | not persisted | DRAFTED_DOCUMENT | yes (returned to the client only) |
| — | `escalation_request` (`migrations/054_feature_port_tables.sql:287`) | no writer | ESCALATION | unused |

### 2.2 Forensic (`apps/forensic-api/src`)

| # | Path | Writes | Output type | Works today? |
|---|---|---|---|---|
| F-1 | `routes/legal.routes.ts:102-108` PATCH `/legal/mappings/:id/confirm` → `services/legal-mapper.ts:79-86` | `legal_mapping.confirmed=true, confirmed_by/at`, **`state_id` unchanged** (attempt-3 bypass) | LEGAL_SECTION_SUGGESTION | yes |
| F-2 | `routes/legal.routes.ts:177-221` POST `/legal/mappings/:id/approve` | `state_id='CONFIRMED', confirmed=TRUE, confirmed_by/at, approved_by/at, rationale?` | LEGAL_SECTION_SUGGESTION | yes |
| F-3 | `routes/legal.routes.ts:146-169` POST `/legal/mappings/:id/reject` | `state_id='REJECTED', rejected_by/at, rejection_reason` | — (reject) | yes |
| F-4 | `routes/legal.routes.ts:116-136` → `legal-mapper.ts:88-95` | INSERT MANUAL confirmed | officer-authored | yes |
| F-5 | `legal-mapper.ts:56-59` (`/legal/map`, entity `forensic_case`/`forensic_finding`) | INSERT AUTO | LEGAL_SECTION_SUGGESTION (raise) | yes |
| F-6 | `routes/finding.routes.ts:66-79` → `storage-adapter.ts:34` (`forensic_finding.json:12-19`) | `ai_finding.state_id` → CONFIRMED / ESCALATED / NEEDS_REVIEW / FALSE_POSITIVE | SUSPECT_LINK or RISK_FLAG | yes. No INSERT path in `src` (rows come from import) |
| F-7 | `routes/report.routes.ts:353-359` (APPROVE: `approved_at, approved_by`) then `:362` `executeTransition` (`state_id`); PUBLISH `:340-351` (state only) | `report.approved_by/at, state_id` | DRAFTED_DOCUMENT when `ai_assisted` | yes. Two separate statements, no transaction. No LLM drafting exists today. |

### 2.3 Social Media (`apps/social-media-api/src`)

| # | Path | Writes | Output type | Works today? |
|---|---|---|---|---|
| S-1 | `routes/escalation.routes.ts:12` → `services/auto-escalation.ts:50-65` (request) | `sm_alert.pending_approval=TRUE, approval_requested_by/at, escalation_reason` | ESCALATION (request) | yes |
| S-2 | `services/auto-escalation.ts:6-47` `checkAndEscalate` (from `connector-scheduler.ts:371-372`) | `pending_approval=TRUE, escalation_level+1` (auto request on SLA breach) | ESCALATION (request) | yes |
| S-3 | `routes/escalation.routes.ts:33-40` → `auto-escalation.ts:68-94` approve | `pending_approval=FALSE, approved_by/at, escalated_from_unit_id, unit_id=parent, escalation_level+1, state_id='ESCALATED'` | ESCALATION | yes |
| S-4 | `routes/escalation.routes.ts:50-57` → `auto-escalation.ts:97-112` reject | `pending_approval=FALSE, approved_by/at, reason+' [REJECTED]'` | — (reject) | yes |
| S-5 | `routes/alert.routes.ts:164-169` action `ESCALATE` | `priority` up, `state_id='ESCALATED'` | ESCALATION | yes |
| S-6 | `routes/alert.routes.ts:110` → `storage-adapter.ts:27` (`sm_alert.json` AUTO_ESCALATE, ESCALATE_SUP, ESCALATE_CR) | `state_id='ESCALATED_CONTROL_ROOM'/'ESCALATED_SUPERVISOR'` | ESCALATION | yes |
| S-7 | `routes/legal.routes.ts:101-105` → `services/legal-mapper.ts:102-108` confirm | `confirmed=true, confirmed_by/at` | LEGAL_SECTION_SUGGESTION | yes |
| S-8 | `routes/legal.routes.ts:115-131` → `legal-mapper.ts:141-156` review (UI: `social-media-ui/src/views/AlertDetail.tsx:300-303`) | `reviewer_status=APPROVED/REJECTED, reviewed_by/at, rationale_text` | LEGAL_SECTION_SUGGESTION | yes |
| S-9 | `routes/legal.routes.ts:153-172` → `legal-mapper.ts:111-119` | INSERT MANUAL, `confirmed=true, reviewer_status='APPROVED'` | officer-authored | yes |
| S-10 | `legal-mapper.ts:56-82` (`/legal/map`): rules first (`legal-rule-evaluator.ts:279-283`, `'RULE_ENGINE'`, which violates the CHECK as in D-11), then keyword AUTO | INSERT AUTO | LEGAL_SECTION_SUGGESTION (raise) | AUTO yes; rule branch **no** |
| S-11 | `connectors/ingestion-pipeline.ts:145-149`, `routes/pipeline.routes.ts:416-431`, `services/classifier.ts:488-494` | `classification_result` category/risk, `classified_by_llm`, `review_status` AUTO_ACCEPTED/NEEDS_REVIEW | RISK_FLAG | yes. **No writer of `REVIEWED`.** |
| S-12 | `connectors/ingestion-pipeline.ts:232-245`, `routes/classify.routes.ts:49-60` | INSERT `sm_alert` state NEW (`AUTO_DETECTED`) | alert creation (not adverse; escalation is) | yes |
| S-13 | `routes/report.routes.ts:555-560` (APPROVE: `approved_by`) then `:562` transition; export `:433, :483, :522` (`exported_at`) | `report_instance.approved_by, state_id, exported_at` | DRAFTED_DOCUMENT when `ai_assisted` | yes |
| S-14 | `routes/report-generate.routes.ts:191-215` LLM draft | not persisted | DRAFTED_DOCUMENT | yes |

## 3. Database design (migration 002 = `data-model/schema-ai-signoff-links.sql`)

### 3.1 Shared machinery (common section, applied to dopams, forensic, social_media)

- **`ai_output_use (output_id PK → ai_output, subject_ref, used_in_txn xid8, used_at, db_role, app_user_id)`.** One row per approval event. It is append-only: UPDATE/DELETE raise `AI_GATE_USE_APPEND_ONLY`, and TRUNCATE raises `AI_GATE_NO_TRUNCATE`. PUBLIC has no privilege on it.
- **`ai_gate_unit_path(unit_id) → ltree`** looks up `organization_unit.hierarchy_path` and returns NULL when the unit is unmapped.
- **`ai_gate_enforce(op, subject_ref, types[], old_link, new_link, old_ai, new_ai, old_approved, event, unit_paths[])`** is SECURITY DEFINER with `search_path = public, pg_temp` and is owned by the migration role. It runs these checks in order:
  1. `AI_GATE_ORIGIN_ONE_WAY` if the row was AI-originated and the update makes it officer-originated.
  2. `AI_GATE_LINK_FROZEN` if the link changes on a row that was approved and this statement is not a new approval event.
  3. When the link is set (or at an event): `AI_GATE_TYPE_MISMATCH` if the type is not allowed; `AI_GATE_SUBJECT_MISMATCH` if `subject_ref` ≠ `'<table>:<pk>'`.
  4. At an approval event on an AI-originated row:
     - `AI_GATE_SIGNOFF_REQUIRED` if there is no link.
     - `AI_GATE_UNIT_MISMATCH` if any unit path is not `<@ node_path`, or, when the unit is unknown, the node is not the state node.
     - `AI_GATE_SIGNOFF_REQUIRED` if the output is not usable.
     - Otherwise insert into `ai_output_use`. On conflict it raises `AI_GATE_OUTPUT_CONSUMED`, unless the existing row is the same subject in the same transaction.
- **`gate_alert_escalation_fn()`** is shared by `dopams.alert` and `social_media.sm_alert`. It reads the optional `pending_approval`/`escalation_level` columns through `to_jsonb(NEW)`.

### 3.2 Per-table rules

The full table is in DATA_MODEL §11. The decisions behind it:

| Table | Approval event | Why |
|---|---|---|
| alert, sm_alert | enter `ESCALATED%`; or, while escalated, `unit_id` changes or `escalation_level` rises with `pending_approval` not true | S-3 moves the unit up and raises the level. S-2 raises the level with pending = TRUE, which is a request and is not gated. A reject (S-4) changes neither. Each escalation step consumes a fresh output. |
| legal_mapping (3 DBs) | `confirmed` false→true, `reviewer_status`→APPROVED, forensic `state_id`→CONFIRMED or `approved_by` set; or `confirmed_by/at` (+ forensic `approved_by/at`) re-stamped on an approved row | Covers D-7, D-8, F-1, F-2, S-7 and S-8. `reviewed_by/at` are not stamps because a later REJECT review also writes them. |
| unocross_draft | state APPROVED, or `approved_by/at` set or re-stamped | D-12 |
| forensic.report | state APPROVED/PUBLISHED, or `approved_by/approved_at/published_at` set or re-stamped | F-7. The re-stamp rule also gates re-approval after NEW_VERSION_PUB (PUBLISHED→DRAFT keeps `approved_by`). |
| report_instance | state APPROVED/EXPORTED, `approved_by` set or re-stamped, or first `exported_at` | S-13. `exported_at` is re-stamped on every export and is not an approval. An export of an unapproved AI report is still gated, because the first `exported_at` makes the row approved. |
| ai_finding | NOT CONFIRMED/ESCALATED → CONFIRMED/ESCALATED | F-6. FALSE_POSITIVE/NEEDS_REVIEW are not gated. Gating them (attempt 2) made rejection impossible. |
| sm classification | `review_status`→REVIEWED | No real writer (S-11). Kept so a future "rely on" path is gated. |
| dopams classification | none | No approval or reliance state on any path (D-13). Only origin and link binding apply. |
| escalation_request | `status`→APPROVED | Dead table, gated so it cannot become a side door. |

Origin markers (NULL counts as AI; a linked row is AI):

| Table | AI-originated when |
|---|---|
| legal_mapping | `mapping_source` IS DISTINCT FROM 'MANUAL' |
| dopams classification | `classified_by` NULL or 'SYSTEM' |
| sm classification | `classified_by_llm` IS NOT FALSE, or `classified_by` NULL or 'SYSTEM' |
| reports | `ai_assisted`, forced true by the trigger when linked |
| alerts, ai_finding, unocross_draft, escalation_request | always (no trustworthy marker; `ai_finding.analysis_source` defaults to 'MANUAL' and is never written) |

The origin test is applied to the combined predicate, not to each column. So the LLM→rules reclassification in `pipeline.routes.ts:419` (`classified_by_llm` true→false while `classified_by='SYSTEM'`) is still allowed.

Unit (R2) resolution:

| Table | Unit taken from |
|---|---|
| alert, sm_alert, escalation_request, report_instance | `unit_id` (report_instance falls back to the case's unit) |
| forensic ai_finding, report | `forensic_case.unit_id` |
| legal_mapping, classification_result | polymorphic entity: dopams via `ai_gate_entity_unit` (names from `services/entity-resolver.ts:28-53`); forensic `forensic_case`/`forensic_finding`; SM `sm_alert`/`sm_case` |
| unocross_draft | every unit in `linked_subjects` |

An unknown entity type, a missing unit or an unmapped unit means the output must be at the state node, which needs a state-level signer. The `hierarchy_path` backfill (§6 step 3) therefore has to come first.

Existing CHECKs are unchanged. All DDL is `IF NOT EXISTS` or drop-and-recreate for triggers and functions, and loads twice.

### 3.3 Residuals (accepted, recorded)

- **Repeat ESCALATE on an already-escalated dopams alert** (D-4 while `state_id='ESCALATED'`) only raises `severity`. dopams has no `escalation_level` column, so the database does not treat it as a new step. The app must refuse ESCALATE from ESCALATED (§5 D-4).
- **The unit check runs against the row's unit at approval time.** A later change to `organization_unit.hierarchy_path` does not re-check past approvals.
- **Rows approved before migration 002 are not re-gated.** Their link stays NULL and is frozen while they remain approved.
- **The database cannot tell that an officer pasted an LLM draft into a report** (D-14, S-14). `ai_assisted` is only as good as the generate route's raise-and-link (§5).

## 4. Transaction pattern (every gated path)

All writes go through `@puda/ai-signoff` (SU-AI-SIGNOFF) on a `PoolClient` inside one transaction.

```
-- (A) when the AI output is produced (or the escalation is requested):
BEGIN;
  SET LOCAL app.user_id = $actingUser;
  INSERT <legacy row> (... pk pre-generated if new ...)  -- or the existing row
  raiseOutput(client, { app, outputType, subjectRef: '<table>:<pk>', nodePath: <unit hierarchy_path | 'ap'>,
                        payload, explanation, sources, modelRef, requestedBy })
  UPDATE <table> SET ai_output_id = $outputId WHERE <pk> = $id;       -- allowed: row not yet approved
COMMIT;

-- (B) approve / confirm / escalate (the existing endpoint, now the sign-off submit):
BEGIN;
  signOff(client, { outputId, signer, posting /* from verified claims only */, decision, basis, modifiedPayload,
    applyLegacyState: (c, outcome) => outcome in (SIGNED_CONCUR, SIGNED_MODIFIED)
        ? <legacy approve UPDATE, unchanged columns + same row>      -- trigger consumes the output
        : <legacy reject UPDATE> })                                    -- rejects are not gated
COMMIT;   -- any P0001 → SU-DB-ERROR-MAPPER → 409 with the AI_GATE_* / AI_SIGNOFF_* code; nothing is written
```

Rules:

- **`requested_by`:**
  - `system:<app>:<service>` for outputs the system raises (D-10, D-13, F-5, S-10, S-11, S-12, auto escalation S-2 and D-5 AUTO_ESCALATE).
  - The requesting officer for manual escalation requests (D-1, S-1). The database's signer ≠ requester check then gives four-eyes.
- **Legacy rows with no link at cutover** (AI rows still pending): the approve endpoint raises the output lazily inside transaction (B), before `signOff`, with `requested_by='system:<app>:legacy-backfill'`.
- **Escalation steps that move the unit** (S-3, D-6): `node_path` must cover the destination (parent) unit, because the trigger checks the NEW `unit_id`. The signer therefore needs jurisdiction over the parent unit.
- **Two-statement approvals** (F-7, S-13) must share one transaction. Same-transaction reuse of the consumed output is allowed; across transactions it fails with `AI_GATE_OUTPUT_CONSUMED`.

## 5. App-code changes the FR-012 build must make (per path)

Every approve/confirm/escalate endpoint below follows these rules:

- **Request body:** `{ decision: 'CONCUR'|'MODIFY'|'REJECT', basis: string (20..4000, VAL-013), modifiedPayload?: object }`. The body never carries rank, node or time.
- **Validation:** missing or invalid basis → 422 `AI_SIGNOFF_BASIS_INVALID`.
- **Offline:** the UI disables the action when `isOffline`.
- **Who may act:** the existing role guards stay. Rank and jurisdiction come from the gate.

| Path | Change |
|---|---|
| D-1/D-2/D-3 | Pick one (operator decision §7-1). **Recommended (a):** add a DOPAMS migration mirroring `social_media/051_tiered_access.sql:28-36` for `alert` (`pending_approval`, `escalation_reason`, `approval_requested_by/at`, `approved_by/at`, `escalation_level`, `escalated_from_unit_id`), additive. D-1 then raises an ESCALATION output (`subjectRef 'alert:<id>'`, `requestedBy` = requester) and links it. D-2 becomes sign-off (B) with `applyLegacyState` = the existing UPDATE. D-3 becomes a REJECT sign-off plus the existing UPDATE. (b) Retire the routes and send EscalationQueue to D-4. |
| D-4 | ESCALATE action: refuse when `state_id='ESCALATED'` (409 `CONFLICT`). Otherwise raise an ESCALATION output (system requester) and sign-off (B) in one transaction, with the decision sheet in the UI. |
| D-5 / S-6 | Workflow ESCALATE/AUTO_ESCALATE/ESCALATE_SUP/ESCALATE_CR: the transition endpoint accepts `{decision, basis}` and runs (B) around `executeTransition`, which must take the caller's `PoolClient` (workflow-bridge change). System AUTO_ESCALATE (sla-scheduler) cannot sign. It must raise the output and leave the alert pending, so the transition is attempted only after sign-off (raise-only, no state change). |
| D-6 | Delete the dead service, or keep it under the D-1/D-2 rules. |
| D-7 / F-1 / S-7 (`/confirm`) | Route through (B). `applyLegacyState` = the existing UPDATE, plus forensic must also set `state_id='CONFIRMED', approved_by/at` (one confirmed meaning). Lazily raise if unlinked. |
| D-8 | Fix the column names (`reviewer_status`, drop `review_reason`, or add it additively; operator §7-2), then (B). |
| F-2 / S-8 | Route through (B). `rationale` (F-2) gets the basis text, and the basis is required. |
| F-3 / S-4 / reject branches | REJECT sign-off plus the existing reject UPDATE in one transaction (not gated, but recorded). |
| D-9 / F-4 / S-9 (manual mapping) | Unchanged (officer-authored, not gated). The UI must not offer "copy AI suggestion as manual". |
| D-10 / F-5 / S-10 | After each AUTO insert, `raiseOutput` LEGAL_SECTION_SUGGESTION in the same transaction (payload §5.1) and link it. |
| D-11 / S-10 rules | Fix the `'RULE_ENGINE'` CHECK violation first (operator §7-3). Then same as D-10. |
| D-12 | Create: raise DRAFTED_DOCUMENT (`subjectRef 'unocross_draft:<id>'`, node = common ancestor of the linked subjects' units, else `ap`) and link. Approve/reject at `:544-553` → (B). The existing self-approval check stays and the database re-checks it. |
| D-13 | No change required. If a future screen lets an officer "accept" a risk flag, it must use the sm-classification pattern. |
| D-14 / S-14 | `/reports/generate` raises a DRAFTED_DOCUMENT output for the generated text and returns `outputId`. Saving that text into `report_instance`/`report` must send `outputId`. The API links it, which makes `ai_assisted=true`. |
| F-6 | Finding transition CONFIRM_*/ESCALATE_* → (B) around `executeTransition` (SUSPECT_LINK when the finding links two persons/entities, else RISK_FLAG. No `finding_type` vocabulary exists in code or migrations today, so the importer must set `finding_type` from a closed list, and the list → type mapping is fixed in `packages/ai-signoff` config). FALSE_POSITIVE → REJECT sign-off plus transition. |
| F-7 / S-13 | APPROVE: wrap the stamp UPDATE and `executeTransition` in one transaction, with (B) before them when `ai_assisted`. Non-AI reports are unchanged. |
| S-1/S-2 | Raise and link an ESCALATION output when the request is made (S-1 requester = officer; S-2 `system:social-media:sla`). Node = parent unit path. |
| S-3 | Becomes (B) with `applyLegacyState` = the existing UPDATE (same transaction as the unit move). For the next step, raise a new output and swap the link in the approving UPDATE (allowed only there). |
| S-11 | None now. Any future REVIEWED writer uses (B). |

**UI changes** (ux/handoff SCR-015, SCR-017, Q-002). Each existing one-click approve/confirm gains the decision sheet: decision radio, required basis with live VAL-013 guidance, and an explicit Reject decision with its own basis. Labels use `<Bilingual tKey>`, buttons use `t()`, and en/hi/pa/te keys go into each app's locales. Screens:

- `dopams-ui/src/views/EscalationQueue.tsx:84-85`: approve/reject.
- `social-media-ui/src/views/AlertDetail.tsx:300-303`: mapping approve/reject.
- `forensic-ui/src/views/CaseDetail.tsx:100-198`: new approve/reject per mapping.
- The DOPAMS/SM/Forensic legal "confirm" buttons, wherever rendered.
- Finding and report transition buttons for AI-assisted items.

### 5.1 Payload and MODIFY ("concur with changes") per output type

| Output type (legacy source) | `payload` raised | MODIFY allowed? Editable fields | Applied on MODIFY |
|---|---|---|---|
| LEGAL_SECTION_SUGGESTION (legal_mapping) | `{statuteId, actName, section, provisionCode?, confidence, rationale?, entityType, entityId}` | **Yes:** `statuteId` (one replacement section; `provisionCode` follows it). Extra sections are added as MANUAL mappings. | `applyLegacyState` also sets `legal_mapping.statute_id`/`provision_code` from `modifiedPayload`. |
| ESCALATION (alert, sm_alert) | `{alertId, reason, fromUnitId, toUnitId, level}` | **No** (concur/reject only). Changing the target is a new request. | — |
| RISK_FLAG (finding, classification) | `{entityType, entityId, category, riskScore, factors}` | **No.** Analyst override stays a separate human action. | — |
| SUSPECT_LINK (ai_finding) | `{findingId, findingType, title, evidenceRefs, confidence}` | **No** | — |
| DRAFTED_DOCUMENT (unocross_draft, report, report_instance, generated text) | `{contentHash (sha256 of content_jsonb), title, templateId?}` + `sources` | **No.** Edit the draft, then raise a new output (the old one is REJECTed or left to expire). The signed content must equal the stored content: the API compares `contentHash` before `signOff` (409 `CONFLICT` on mismatch). | — |
| PATROL_RECOMMENDATION (kavach, not legacy) | per LLD FR-014 | **Yes:** officers/vehicles per area (bounded by station strength) | per LLD FR-014 |

This matches UX Q-009's proposal (MODIFY only for patrol and legal) and makes the DRAFTED_DOCUMENT choice explicit.

## 6. Migration rollout order (this migration ships with the app changes)

1. **FR-001 runner extension.** Each app's `scripts/migrate.ts` applies `packages/ai-signoff/migrations/*` after its own migrations, in a transaction per file.
2. **Migration 001** (`schema-ai-signoff.sql`). This can ship early because it only adds new tables.
3. **Backfill `organization_unit.hierarchy_path`** (CAV-B04, a data-repair migration touching only that column). Without it, every gated approval needs a state-level signer.
4. **CAV-B05 roles.** The migrator owns all objects, including `ai_gate_enforce` and `ai_output_use`. Runtime logins get DML only, with no TRIGGER/ALTER/TRUNCATE and no privilege on `ai_output_use`. Deploy URLs switch to the runtime logins.
5. **One release containing migration 002 + every §5 app change + UI changes.** The pre-start migration runs, then the new app version starts. Between the two, the old app's approvals fail closed (`AI_GATE_SIGNOFF_REQUIRED`), so run it in a maintenance window with approvals paused. Never deploy 002 without the app changes.
6. **Post-deploy.** Run `verify.sh` against a production-like copy, plus the §10 app tests. Monitor `AI_GATE_*` 409 rates.
7. **Rollback.** `DROP TRIGGER trg_gate ON <table>` (operator approval) restores the legacy behaviour. Columns, indexes and the ledger stay (additive, harmless).

## 7. Needs operator decision

1. **DOPAMS escalation routes D-1..D-3 are broken today** (missing `alert` columns). Choose (a) an additive DOPAMS migration adding the columns (recommended), or (b) retire the routes and point EscalationQueue at the ESCALATE action.
2. **DOPAMS `/legal/mappings/:id/review` and the pending list** use non-existent `review_status`/`review_reason`. Fix them as part of FR-012.
3. **Rule-engine mappings** (`'RULE_ENGINE'`) violate the live `mapping_source` CHECK in DOPAMS and SM. Either widen the CHECK as a strict superset (`AUTO, MANUAL, RULE_ENGINE`; the gate already treats it as AI) or map it to `'AUTO'` in code.
4. **SM workflow escalations to supervisor/control room** (`ESCALATED_SUPERVISOR`, `ESCALATED_CONTROL_ROOM`, incl. system AUTO_ESCALATE) are gated as ESCALATION. This is conservative, and every AI-alert escalation then needs an SDPO+ sign-off. The operator may narrow it to `ESCALATED` only.
5. **Error-taxonomy amendment** (contracts are owned elsewhere). Add `AI_GATE_SUBJECT_MISMATCH`, `AI_GATE_UNIT_MISMATCH`, `AI_GATE_ORIGIN_ONE_WAY`, `AI_GATE_LINK_FROZEN`, `AI_GATE_OUTPUT_CONSUMED` (all 409, P0001, `db_source: ai_gate_enforce`) and `AI_GATE_USE_APPEND_ONLY` (500, alert). Update `db_source` of `AI_GATE_SIGNOFF_REQUIRED`/`AI_GATE_TYPE_MISMATCH` to `ai_gate_enforce`. Gate C must re-run.

## 8. Error cases (API mapping via SU-DB-ERROR-MAPPER)

| Scenario | Code | HTTP |
|---|---|---|
| Approve without a linked, signed output | `AI_GATE_SIGNOFF_REQUIRED` | 409 |
| Linked output of the wrong type | `AI_GATE_TYPE_MISMATCH` | 409 |
| Output belongs to another row / has no subject | `AI_GATE_SUBJECT_MISMATCH` (taxonomy amendment) | 409 |
| Output node does not cover the row's unit | `AI_GATE_UNIT_MISMATCH` (amendment) | 409 |
| AI row relabelled as officer-originated | `AI_GATE_ORIGIN_ONE_WAY` (amendment) | 409 |
| Link cleared or swapped after approval | `AI_GATE_LINK_FROZEN` (amendment) | 409 |
| Output already used for another approval | `AI_GATE_OUTPUT_CONSUMED` (amendment) | 409 |
| Basis invalid, self, out of scope, rank, expired, not pending | existing `AI_SIGNOFF_*` | 422/403/409 |

## 9. Schema grounding (`\d`, fresh build from branch migrations, 2026-12-02)

- **dopams.alert:** `alert_id uuid PK, state_id varchar(64) NOT NULL default 'OPEN', severity, unit_id uuid → organization_unit`. There is **no** `pending_approval`, `escalation_level`, `approved_by` or `escalation_reason`.
- **dopams.legal_mapping:** `mapping_source text default 'AUTO'` CHECK (AUTO, MANUAL); `confirmed bool default false, confirmed_by uuid, confirmed_at, reviewer_status varchar(20) default 'PENDING', reviewed_by, reviewed_at`. No `review_status`/`review_reason`.
- **dopams.classification_result:** `classified_by text default 'SYSTEM', analyst_override bool, review_status text default 'PENDING'` (no CHECK).
- **dopams.unocross_draft:** `state_id` CHECK (DRAFT, PENDING_APPROVAL, APPROVED, REJECTED); `approved_by uuid, approved_at, linked_subjects jsonb`.
- **dopams.escalation_request:** `status` CHECK (PENDING, APPROVED, REJECTED); `unit_id, alert_id NOT NULL`.
- **forensic.legal_mapping:** `state_id text default 'SUGGESTED'` CHECK (SUGGESTED, CONFIRMED, REJECTED, PENDING_APPROVAL); `confirmed, confirmed_by/at, approved_by/at, rejected_*`.
- **forensic.ai_finding:** `state_id varchar(64) default 'UNREVIEWED', case_id NOT NULL → forensic_case, analysis_source varchar(20) default 'MANUAL'`.
- **forensic.report:** `state_id default 'DRAFT', approved_by → user_account, approved_at, published_at, case_id NOT NULL`.
- **forensic.forensic_case:** `unit_id → organization_unit`.
- **social_media.legal_mapping:** CHECKs `mapping_source` (AUTO, MANUAL) and `reviewer_status` (PENDING, APPROVED, REJECTED).
- **social_media.classification_result:** `review_status` CHECK (AUTO_ACCEPTED, NEEDS_REVIEW, REVIEWED, AUTO_REJECTED), `classified_by text default 'SYSTEM'`, `classified_by_llm bool default false`.
- **social_media.report_instance:** `approved_by → user_account, exported_at, unit_id, case_id`.
- **social_media.sm_alert:** `pending_approval bool default false, escalation_level int default 0, approved_by/at, approval_requested_by/at, escalated_from_unit_id, unit_id`.
- **organization_unit (all 3):** `+ hierarchy_path ltree` (amendments). Required columns are dopams/forensic `name, code` and SM `name, unit_type`.

## 10. Verification evidence and test specification

**DB evidence:** `docs/spec/ap-kavach/data-model/verify.sh`, run from the repo root. It does a clean build from repo migrations plus the artefact DDL, loaded twice. Result 2026-12-02: **135 passed, 0 failed**, on two consecutive clean runs.

- The 61 `cavb08(...)` probes cover every Gate B attempt-3 vector and the happy paths.
- One `signoff: Telugu basis accepted` probe covers the coordinator's basis CHECK change. The punctuation-only basis test is unchanged and still rejected.
- Earlier tests are unchanged apart from the link-FK counts (dopams 4→5, social_media 3→4: the new `alert` and `sm_alert` links).

| Vector (attempt 3) | Probes |
|---|---|
| One output reused for many rows | `legal: reuse another row's signed output`, `alert: escalation output of another alert` (SUBJECT_MISMATCH); `legal: same output re-approves after un-confirm`, `alert: next escalation step reuses consumed output` (OUTPUT_CONSUMED); `signed output with no subject_ref` |
| Cross-subject / cross-unit | `alert: output for another unit`, `legal: output node does not cover…` (dopams, forensic), `alert: unmapped unit needs state-node output` |
| Unlinking / swapping after approval | `legal: unlink after approval`, `swap link after approval`, `unlink together with un-confirm`; forensic legal and report `unlink after approval`; `sm alert: swap link outside an escalation step` |
| NULL origin | `legal: NULL mapping_source counts as AI`, `NULL->MANUAL relabel`, `sm classification: NULL origin markers count as AI` |
| AUTO→MANUAL | dopams and forensic `AUTO->MANUAL relabel` |
| LLM/SYSTEM→human | `dopams classification: SYSTEM->human`, `sm classification: LLM/SYSTEM->human` (and the allowed LLM→rules reclassify) |
| ai_assisted flip | forensic and SM `report: ai_assisted true->false`; `clearing link of a derived AI report` |
| Forensic confirmed=true path | `forensic legal: /confirm path sets confirmed=true only`, `approved_by stamp alone`, `state CONFIRMED without link` |
| Every approval column | dopams `reviewer_status APPROVED`, `/confirm`; unocross `approved_by stamp alone`; report `approved_at`; SM `approved_by`, `approveEscalation`, `workflow ESCALATE_SUP`, `ESCALATED (ESCALATE action)`; `escalation_request APPROVED` |
| Wrong type / unsigned / rejected | `output of wrong type`, `linked output still pending`, `linked output REJECTed` |
| Not over-gated | `MANUAL mapping entered confirmed needs no output`, `finding: FALSE_POSITIVE not gated`, `sm alert: escalation request not gated`, `LLM->rules reclassify stays AI (allowed)` |
| Happy paths | own signed output approves its own row: dopams legal / alert / alert-at-state-node / unocross; forensic legal / finding / two-statement report approve in one transaction; SM alert / next step with fresh output / report / legal; ledger row recorded; linking derives `ai_assisted` |

**App tests the FR-012 build must add** (TS-FR012-INT, per app, against a DB with migration 002):

| Test | Expected |
|---|---|
| Each §5 path's happy flow | Raise → sign (other officer, basis) → approve: 200. Legacy columns set, `ai_signoff` row, `ai_output_use` row, all in one transaction. |
| Approve without basis | 422 `AI_SIGNOFF_BASIS_INVALID`; no row changed |
| Approve by the requester | 403/409 `AI_SIGNOFF_SELF` |
| Approve out of jurisdiction or below rank | `AI_SIGNOFF_OUT_OF_SCOPE` / `AI_SIGNOFF_RANK` |
| Reject | `ai_signoff` REJECT plus the legacy reject state; the row is not approvable afterwards without a new output |
| Forensic `/confirm` | Goes through the gate and sets `state_id='CONFIRMED'` |
| Old one-click call (no decision/basis) | 422 |
| Concurrent double approve | Exactly one 200; the other gets 409 `AI_SIGNOFF_NOT_PENDING` |
| Rollback on legacy UPDATE failure | No `ai_signoff`, no `ai_output_use` (single transaction) |
| Gate probes run as the runtime login (CAV-B05) | `ALTER TABLE … DISABLE TRIGGER` denied; `INSERT INTO ai_output_use` denied |

SQL invariants (must return 0 after any app test):

```sql
-- every approved AI-originated row approved after cutover is linked to a signed output bound to it
SELECT count(*) FROM legal_mapping lm
 WHERE lm.mapping_source IS DISTINCT FROM 'MANUAL' AND lm.confirmed AND lm.confirmed_at > :cutover
   AND NOT EXISTS (SELECT 1 FROM ai_output o JOIN ai_output_use u USING (output_id)
                    WHERE o.output_id = lm.ai_output_id AND o.subject_ref = 'legal_mapping:' || lm.mapping_id
                      AND ai_output_is_usable(o.output_id));
-- no output consumed for two subjects
SELECT count(*) FROM ai_output_use u JOIN ai_output o USING (output_id) WHERE o.subject_ref IS DISTINCT FROM u.subject_ref;
```

## 8. Operator decisions on §7 (2026-12-02)

1. DOPAMS `alert` gets the escalation-approval columns via an additive migration modelled on social_media 051 (FR-001/FR-012 implementation).
2. DOPAMS `/legal/mappings/:id/review` writing non-existent columns is an existing bug, fixed with the FR-001 green baseline.
3. `mapping_source` CHECK in DOPAMS and Social Media is widened (strict superset) to include `RULE_ENGINE`; `RULE_ENGINE` rows are AI-originated and gated.
4. Social Media escalations: add a one-way `escalation_source` (`AI` | `SLA` | `OFFICER`) on `sm_alert`; only AI-sourced escalations are gated, NULL counts as AI. SLA/time-based and officer-initiated escalations are not AI outputs.
5. The six `AI_GATE_*` codes are in `contracts/error-taxonomy.yaml` (validator PASS).
