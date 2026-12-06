# FR-012 (part): Gate enforcement on the existing apps' approval paths — CAV-B08
*Tier: 3 | LLD Version: 3 (aligned to SU-AI-SIGNOFF v3) | Source: `docs/spec/ap-kavach/requirements.md` FR-012 (AC-012-1..6), §0.6 row "server timestamp, no bypass or backdating"*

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
  - contracts.shared-utilities.SU-AI-SIGNOFF    # v3: raiseOutput, signOffAndApply + LegacyStateRegistry, assertUsable
  - contracts.shared-utilities.SU-DB-ERROR-MAPPER
  - contracts.api.openapi./api/v1/ai-outputs/{outputId}/signoff
  - contracts.error-taxonomy (amendment required, §8)
  - ux.handoff SCR-015, SCR-017, Q-002, Q-009
last_updated: 2026-12-02
version: 3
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
| forensic.report | first approval; entry into APPROVED/PUBLISHED from any other state; or `approved_by`/`approved_at` re-stamped. `published_at` is not a stamp. | F-7. PUBLISH of an approved version is not a new approval. NEW_VERSION_PUB (PUBLISHED→DRAFT, `forensic_report.json:17`) keeps the stamps, so the row stays "approved" and its old link stays frozen. Re-approval re-stamps `approved_at` and swaps the link to the new version's signed output in the same statement (§4.1, Gate C att. 3 F-002). Re-entering APPROVED/PUBLISHED without that fails `AI_GATE_OUTPUT_CONSUMED`. |
| report_instance | first approval; entry into APPROVED/EXPORTED from any other state; or `approved_by` re-stamped | S-13. No un-approve path today (REJECT is IN_REVIEW→DRAFT, before approval); the state-entry rule covers any future one. `exported_at` is re-stamped on every export and is not an approval. An export of an unapproved AI report is still gated, because the first `exported_at` makes the row approved. |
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

- **Repeat ESCALATE on an already-escalated alert** (D-4/S-5 while `state_id='ESCALATED'`) only raises `severity`/`priority`. It is not a new step for the database unless `escalation_level` or `unit_id` changes. The app must refuse ESCALATE from ESCALATED (§5 D-4).
- **`sm_alert.escalation_source` = `'SLA'`/`'OFFICER'` is the app's claim** (CAV-C03a). The database prevents relabelling an open AI escalation but cannot verify an SLA breach. The API may set `'SLA'` only from the SLA scheduler and `'OFFICER'` only from an authenticated officer request, with `approval_requested_by` recorded (§5 S-1/S-2/S-5).
- **The unit check runs against the row's unit at approval time.** A later change to `organization_unit.hierarchy_path` does not re-check past approvals.
- **Rows approved before migration 002 are not re-gated.** Their link stays NULL and is frozen while they remain approved.
- **The database cannot tell that an officer pasted an LLM draft into a report** (D-14, S-14). `ai_assisted` is only as good as the generate route's raise-and-link (§5).

## 4. Single write path: `signOffAndApply()` (every sign-off; contract SU-AI-SIGNOFF v3)

There is exactly one way to record a sign-off: `@puda/ai-signoff` `signOffAndApply(client, registry, args)`. The contract `contracts/shared-utilities.yaml` SU-AI-SIGNOFF v3 is authoritative; this section only adds the per-table detail.

Every caller is a thin wrapper that builds `args` and calls it:
- the generic `POST /api/v1/ai-outputs/:id/signoff`;
- the federated KAVACH queue (forwarded to the owning app with a delegation token);
- every legacy approve/confirm/escalate/transition endpoint (§5).

`signOff()` is internal and not exported. A lint/test asserts that no other `INSERT INTO ai_signoff` exists in any app.

### 4.1 Raise and link at production time (A); raise-only for re-approval

Raise **and link** only while the legacy row is not approved. When the row is still "approved" by its retained stamps, the link is frozen (R5) and linking alone fails `AI_GATE_LINK_FROZEN`. This is the forensic report after NEW_VERSION_PUB, the only un-approve path among the gated tables (checked: unocross REJECTED is terminal, SM report REJECT precedes approval, legal mappings/findings/alerts have no path back, and alerts leave ESCALATED via RESOLVE). In that case the new version's output is raised **without linking** (`raiseOutput` with `subjectRef 'report:<pk>'`). The link is swapped by `apply()` in the approving statement (§4.2 step 7).

```
BEGIN;                                   -- when the AI output is produced or an AI escalation is requested
  SET LOCAL app.user_id = $actingUser;
  INSERT <legacy row> (... pk pre-generated if new ...)  -- or the existing row
  raiseOutput(client, { app, outputType, subjectRef: '<table>:<pk>', nodePath: <unit hierarchy_path | 'ap'>,
                        payload, explanation, sources, modelRef, requestedBy })
  UPDATE <table> SET ai_output_id = $outputId WHERE <pk> = $id;       -- allowed: row not yet approved
COMMIT;
```

### 4.2 `signOffAndApply()`: one transaction, in this order

```
signOffAndApply(client, registry, { outputId? | subjectRef?, principal, decision, basis, modifiedPayload?, extra? })
BEGIN;
  SET LOCAL app.user_id = principal.userId;
  1. resolve target: outputId → SELECT … FROM ai_output … FOR UPDATE → subject_ref
                     (or subjectRef given directly by a legacy wrapper / the generic route for an unlinked row)
  2. registry lookup BEFORE any insert, keyed by the table part of subject_ref:
       subject_ref NULL or app = 'kavach'      → entry must be 'NO_LEGACY_STATE' (no legacy effect)
       entry is a LegacyStateHandler          → continue
       no entry                               → INTERNAL_ERROR, ROLLBACK, nothing written
  3. no signable output for the row (ai_output_id IS NULL, or the linked output is no longer PENDING_REVIEW and no
     pending output with this subject_ref exists) and the entry has lazyRaise
       → outputId := handler.lazyRaise(client, pk)   -- raiseOutput(requested_by='system:<app>:legacy-backfill')
                                                      -- + link only if the row is not approved — SAME transaction
  4. signer := signerFromClaims(principal, output.node_path)          -- SIGNER_POSTING_REQUIRED
  5. MODIFY with !handler.modifyAllowed → AI_SIGNOFF_MODIFY_NOT_ALLOWED;
     handler.contentHashCheck (DRAFTED_DOCUMENT) false → CONFLICT
  6. INSERT ai_signoff (...)                       -- DB validates; trigger sets ai_output.status
  7. legacyState := handler.apply(client, pk, outcome, { outputId, decision, basis, modifiedPayload, signer, extra })
                                                   -- approving outcomes: the FIRST statement sets ai_output_id = ctx.outputId
                                                   -- together with the approval stamp / state entry (one UPDATE), so a
                                                   -- re-approval swaps the link exactly where the DB allows it (R5);
                                                   -- trg_gate → ai_gate_enforce checks the NEW output (signed, subject,
                                                   -- unit, unconsumed) and consumes it
COMMIT;   -- any error → ROLLBACK of everything; P0001 → SU-DB-ERROR-MAPPER → that code's taxonomy status (§8)
```

Because of step 3, the generic and federated routes can also sign a legacy row that was unlinked at cutover; lazy raising is not limited to the wrappers. Because of step 2, an unknown table can never yield a signed output without its legacy effect.

**Startup check (each app).** `registerAiSignoffRoutes` runs this query and refuses to start (INTERNAL_ERROR logged, process exits 1) if any table with a `trg_gate` trigger has no registry entry:

```sql
SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
 WHERE t.tgname = 'trg_gate' AND NOT t.tgisinternal
```

It refuses equally if an entry is `'NO_LEGACY_STATE'` for any of those tables. `'NO_LEGACY_STATE'` is only for kavach outputs or a NULL `subject_ref`.

**REJECT keeps the link.** `apply(…, 'REJECTED', …)` never clears or changes `ai_output_id`, so the row records which AI output was rejected. A raise-only output that was rejected (re-approval case) is still found through its `subject_ref`. If the row is not approved, R5 allows a later raise to swap the link (§3.1).

**Re-approval (F-002), in database terms:**
- The only statement that may change the link of an approved row also re-stamps `approved_at`/`approved_by`, or enters an approved state.
- In that statement the new output must be signed (CONCUR/MODIFY), have `subject_ref` = this row, cover the row's unit, and not be consumed. The old output is consumed and can never approve again.
- Clearing the link in that statement fails `AI_GATE_SIGNOFF_REQUIRED`. Swapping without a re-stamp fails `AI_GATE_LINK_FROZEN`.
- `verify.sh` probes `f002(...)` cover publish → NEW_VERSION_PUB → edit → raise → sign → re-approve, and each refusal.

**Contract amendment needed (SU-AI-SIGNOFF v4):** `LegacyStateHandler.apply` ctx gains `outputId: string` (the output just signed), and `lazyRaise` links only when the row is not approved.

### 4.3 `legacyStateRegistry`

The registry lives in `packages/ai-signoff/src/legacy-registry.ts`; each app registers its handlers at startup.

| Table (subject_ref) | App | `apply` on SIGNED_CONCUR / SIGNED_MODIFIED | `apply` on REJECTED | `lazyRaise` | `modifyAllowed` / `contentHashCheck` |
|---|---|---|---|---|---|
| `alert` | dopams | D-2 UPDATE (`pending_approval=FALSE, state_id='ESCALATED', escalation_level+1, approved_by/at`, unit → parent when `extra.moveToParent`), or `executeTransition(client, …, extra.transitionId)` for D-4/D-5 | D-3 UPDATE | ESCALATION | false / — |
| `escalation_request` | dopams | `status='APPROVED', approved_by, decision_reason=basis` | `status='REJECTED', approved_by, decision_reason=basis` | ESCALATION | false / — |
| `legal_mapping` | dopams | `confirmed=true, confirmed_by/at, reviewer_status='APPROVED', reviewed_by/at`; MODIFY also sets `statute_id`/`provision_code` | `reviewer_status='REJECTED', reviewed_by/at` | LEGAL_SECTION_SUGGESTION | **true** / — |
| `unocross_draft` | dopams | `state_id='APPROVED', approved_by/at` | `state_id='REJECTED', rejection_reason=basis` | DRAFTED_DOCUMENT | false / hash of `content_jsonb` |
| `classification_result` | dopams | **no approval effect** (returns `{}`): no approval or reliance state exists (DATA_MODEL §11); the sign-off is recorded only | no legacy change (returns `{}`) | RISK_FLAG | false / — |
| `legal_mapping` | forensic | `state_id='CONFIRMED', confirmed=TRUE, confirmed_by/at, approved_by/at, rationale=basis`; MODIFY sets `statute_id` | `state_id='REJECTED', rejected_by/at, rejection_reason=basis` | LEGAL_SECTION_SUGGESTION | **true** / — |
| `ai_finding` | forensic | `executeTransition(client, …, CONFIRM_* / ESCALATE_*)` | `executeTransition(client, …, REJECT_FP_*)` | SUSPECT_LINK / RISK_FLAG (§5 F-6) | false / — |
| `report` | forensic | `UPDATE report SET ai_output_id = ctx.outputId, approved_at = now(), approved_by = signer` (one statement: the gated event that also swaps the link on re-approval) + `executeTransition(client, …, APPROVE)` | `executeTransition(client, …, REJECT)` | DRAFTED_DOCUMENT (only if `ai_assisted`) | false / hash of `content_jsonb` |
| `legal_mapping` | social-media | `reviewer_status='APPROVED', reviewed_by/at, confirmed=true, confirmed_by/at`; MODIFY sets `statute_id` | `reviewer_status='REJECTED', reviewed_by/at` | LEGAL_SECTION_SUGGESTION | **true** / — |
| `classification_result` | social-media | `review_status='REVIEWED', reviewed_by/at` (no caller today) | no legacy change (returns `{}`) | RISK_FLAG | false / — |
| `report_instance` | social-media | `UPDATE report_instance SET ai_output_id = ctx.outputId, approved_by = signer` (one statement) + `executeTransition(client, …, APPROVE)` | `executeTransition(client, …, REJECT)` | DRAFTED_DOCUMENT (only if `ai_assisted`) | false / hash of `content_jsonb` |
| `sm_alert` | social-media | S-3 UPDATE (unit → parent, level+1, `state_id='ESCALATED'`) or `executeTransition(client, …)` for S-5/S-6 | S-4 UPDATE | ESCALATION (only if `escalation_source` is NULL/'AI') | false / — |

These 12 entries cover every table with a `trg_gate` (dopams 5, forensic 3, social_media 4). Every approving `apply` sets `ai_output_id = ctx.outputId` in the same UPDATE as its approval stamp or state change. That is a no-op when the row is already linked to this output, and the link swap when it is a re-approval. `executeTransition` must accept the caller's `PoolClient` (workflow-bridge change in all three apps) so the transition commits with the sign-off.

### 4.4 Rules

- **`requested_by`:**
  - `system:<app>:<service>` for outputs the system raises (D-10, D-11, F-5, S-10, S-11, S-12, AI-sourced auto escalation such as D-5 AUTO_ESCALATE).
  - `system:<app>:legacy-backfill` for `lazyRaise` **only when no human requester is known** (amended, AM-012-L1).
  - The requesting officer for officer-requested AI escalations. The database's signer ≠ requester check then gives four-eyes.
- **Escalation steps that move the unit** (S-3, D-2): `node_path` must cover the destination (parent) unit, because the trigger checks the NEW `unit_id`.
- **Two-statement legacy effects** (report stamp + transition) run inside the one transaction. Same-transaction reuse of the consumed output is allowed by the ledger.

## 5. App-code changes the FR-012 build must make (per path)

Every approve/confirm/escalate endpoint below follows these rules:

- **Request body:** `{ decision: 'CONCUR'|'MODIFY'|'REJECT', basis: string (20..4000, VAL-013), modifiedPayload?: object }`. The body never carries rank, node or time.
- **Validation (two layers, two codes):**
  - Request-schema layer (`basis: {type: string, minLength: 20, maxLength: 4000}`, `decision` enum): a missing basis, fewer than 20 characters, more than 4000, or a missing/unknown decision → 400 `VALIDATION_ERROR` (Fastify schema; nothing reaches the DB).
  - DB word rule (`ai_signoff_basis_check`: two whitespace-separated runs of ≥ 3 non-space/punct/digit characters; Telugu passes): a basis of ≥ 20 characters that fails it → 400 `AI_SIGNOFF_BASIS_INVALID` (mapped from the CHECK by SU-DB-ERROR-MAPPER).
- **Implementation:** every endpoint below is a thin wrapper. It authenticates, maps legacy params to `{subjectRef: '<table>:<pk>' (or outputId), principal, decision, basis, modifiedPayload, extra}` and calls `signOffAndApply()` (§4), which lazily raises if the row is unlinked. The wrapper never writes the legacy row or `ai_signoff` itself.
- **Offline:** the UI disables the action when `isOffline`.
- **Who may act:** the existing role guards stay. Rank and jurisdiction come from the gate.

| Path | Change |
|---|---|
| D-1/D-2/D-3 | The `alert` columns now exist (decided; `schema-amendments.sql` CAV-C03c, shipped as a DOPAMS migration). D-1 keeps its UPDATE and, in the same transaction, raises an ESCALATION output (`subjectRef 'alert:<id>'`, `requestedBy` = requester, node = parent unit's path) and links it (A). D-2 → wrapper over `signOffAndApply` (CONCUR, registry `alert`.approve). D-3 → wrapper (REJECT). |
| D-4 | ESCALATE action: refuse when `state_id='ESCALATED'` (409 `CONFLICT`). Otherwise raise (A) and call `signOffAndApply` with `extra.transitionId`, with the decision sheet in the UI. |
| D-5 / S-6 | Workflow ESCALATE/AUTO_ESCALATE/ESCALATE_SUP/ESCALATE_CR: the transition endpoint accepts `{decision, basis}` and calls `signOffAndApply` (registry runs `executeTransition(client, …)`). For SM, OFFICER-sourced manual transitions (ESCALATE_SUP/ESCALATE_CR by an analyst) set `escalation_source='OFFICER'` in the same statement and are not gated; AI-sourced ones (AUTO_ESCALATE, escalations of AI-detected alerts without officer request) go through the gate. System AUTO_ESCALATE (sla-scheduler) cannot sign. It must raise the output and leave the alert pending, so the transition is attempted only after sign-off (raise-only, no state change). |
| D-6 | Delete the dead service, or keep it under the D-1/D-2 rules. |
| D-7 / F-1 / S-7 (`/confirm`) | Wrapper over `signOffAndApply` (CONCUR). The registry sets the full confirmed state; forensic also sets `state_id='CONFIRMED', approved_by/at` (one confirmed meaning). Unlinked rows are lazily raised inside `signOffAndApply`. |
| D-8 | Column-name bug (`review_status`/`review_reason`) is fixed in **FR-001** (green baseline), not here. FR-012 only turns the fixed route into a wrapper over `signOffAndApply`. |
| F-2 / S-8 | Wrapper over `signOffAndApply`. `rationale` (F-2) gets the basis text, and the basis is required. |
| F-3 / S-4 / reject branches | Wrapper over `signOffAndApply` (REJECT); the registry's `reject` applies the legacy reject (not gated, but recorded). |
| D-9 / F-4 / S-9 (manual mapping) | Unchanged (officer-authored, not gated). The UI must not offer "copy AI suggestion as manual". |
| D-10 / F-5 / S-10 | After each AUTO insert, `raiseOutput` LEGAL_SECTION_SUGGESTION in the same transaction (payload §5.1) and link it. |
| D-11 / S-10 rules | The CHECK now admits `'RULE_ENGINE'` (CAV-C03b, AI-originated, gated). Same as D-10. |
| D-12 | Create: raise DRAFTED_DOCUMENT (`subjectRef 'unocross_draft:<id>'`, node = common ancestor of the linked subjects' units, else `ap`) and link. Approve/reject at `:544-553` → wrapper over `signOffAndApply`. The existing self-approval check stays and the database re-checks it. |
| D-13 | No change required. If a future screen lets an officer "accept" a risk flag, it must add a registry entry and go through `signOffAndApply`. |
| D-14 / S-14 | `/reports/generate` raises a DRAFTED_DOCUMENT output for the generated text and returns `outputId`. Saving that text into `report_instance`/`report` must send `outputId`. The API links it, which makes `ai_assisted=true`. |
| F-6 | Finding transition CONFIRM_*/ESCALATE_*/REJECT_FP_* → wrapper over `signOffAndApply` (registry runs `executeTransition`) (SUSPECT_LINK when the finding links two persons/entities, else RISK_FLAG. No `finding_type` vocabulary exists in code or migrations today, so the importer must set `finding_type` from a closed list, and the list → type mapping is fixed in `packages/ai-signoff` config). FALSE_POSITIVE = REJECT decision. |
| F-7 / S-13 | APPROVE/REJECT on an `ai_assisted` report → wrapper over `signOffAndApply` (registry does the stamp + transition). Non-AI reports keep the existing route, but its stamp + transition move into one transaction. NEW_VERSION_PUB on a published AI-assisted report: the edit flow raises the new version's DRAFTED_DOCUMENT output **without linking** (§4.1); APPROVE then signs it, and the registry swaps the link while re-stamping `approved_at`. PUBLISH needs no new sign-off. |
| S-1/S-2/S-5 | S-2 (SLA scheduler) sets `escalation_source='SLA'` with the request: not an AI output, no raise, approval not gated. S-1/S-5 officer requests set `escalation_source='OFFICER'` and `approval_requested_by`: not gated. AI-sourced requests (`escalation_source='AI'`, e.g. a classifier/rule recommending escalation) raise and link an ESCALATION output (A), node = parent unit path. The source is set in the request statement; it cannot be relabelled while the escalation is open. |
| S-3 | For AI-sourced escalations → wrapper over `signOffAndApply` (registry `sm_alert`.approve = the existing UPDATE incl. the unit move). SLA/OFFICER-sourced approvals keep the existing route with a required basis recorded in `escalation_reason`. For the next step, raise a new output and swap the link in the approving UPDATE (allowed only there). |
| S-11 | None now. Any future REVIEWED writer goes through `signOffAndApply`. |

**UI changes** (ux/handoff SCR-015, SCR-017, Q-002). Each existing one-click approve/confirm gains the decision sheet: decision radio, required basis with live VAL-013 guidance, and an explicit Reject decision with its own basis. Labels use `<Bilingual tKey>`, buttons use `t()`, and en/hi/pa/te keys go into each app's locales. Screens:

- `dopams-ui/src/views/EscalationQueue.tsx:84-85`: approve/reject.
- `social-media-ui/src/views/AlertDetail.tsx:300-303`: mapping approve/reject.
- `forensic-ui/src/views/CaseDetail.tsx:100-198`: new approve/reject per mapping.
- The DOPAMS/SM/Forensic legal "confirm" buttons, wherever rendered.
- Finding and report transition buttons for AI-assisted items.

### 5.1 Payload and MODIFY ("concur with changes") per output type

| Output type (legacy source) | `payload` raised | MODIFY allowed? Editable fields | Applied on MODIFY |
|---|---|---|---|
| LEGAL_SECTION_SUGGESTION (legal_mapping) | `{statuteId, actName, section, provisionCode?, confidence, rationale?, entityType, entityId}` | **Yes:** `statuteId` (one replacement section; `provisionCode` follows it). Extra sections are added as MANUAL mappings. | The registry `approve` also sets `legal_mapping.statute_id`/`provision_code` from `modifiedPayload`. |
| ESCALATION (alert, sm_alert) | `{alertId, reason, fromUnitId, toUnitId, level}` | **No** (concur/reject only). Changing the target is a new request. | — |
| RISK_FLAG (finding, classification) | `{entityType, entityId, category, riskScore, factors}` | **No.** Analyst override stays a separate human action. | — |
| SUSPECT_LINK (ai_finding) | `{findingId, findingType, title, evidenceRefs, confidence}` | **No** | — |
| DRAFTED_DOCUMENT (unocross_draft, report, report_instance, generated text) | `{contentHash (sha256 of content_jsonb), title, templateId?}` + `sources` | **No.** Edit the draft, then raise a new output (the old one is REJECTed or left to expire). The signed content must equal the stored content: `signOffAndApply` compares `contentHash` before inserting the sign-off (409 `CONFLICT` on mismatch). | — |
| PATROL_RECOMMENDATION (kavach, not legacy) | per LLD FR-014 | **Yes:** officers/vehicles per area (bounded by station strength) | per LLD FR-014 |

This matches UX Q-009's proposal (MODIFY only for patrol and legal) and makes the DRAFTED_DOCUMENT choice explicit.

## 6. Migration rollout order (this migration ships with the app changes)

1. **FR-001 runner extension.** Each app's `scripts/migrate.ts` applies `packages/ai-signoff/migrations/*` after its own migrations, in a transaction per file.
2. **Migration 001** (`schema-ai-signoff.sql`). This can ship early because it only adds new tables.
3. **Backfill `organization_unit.hierarchy_path`** (CAV-B04, a data-repair migration touching only that column). Without it, every gated approval needs a state-level signer.
4. **CAV-B05 roles** (`data-model/schema-roles.sql`; canonical logins `<app>_migrator` / `<app>_api` / `<app>_worker`). The migrator owns all objects, including `ai_gate_enforce` and `ai_output_use`. `ai_gate_enforce` is executable by `ai_signoff_runtime` (the trg_gate functions call it as the caller) but refuses a direct call (`pg_trigger_depth() = 0` → `AI_GATE_USE_APPEND_ONLY`), so a runtime login can never pre-burn an output. Runtime logins get DML only, with no TRIGGER/ALTER/TRUNCATE and no privilege on `ai_output_use`. Deploy URLs switch to the runtime logins.
5. **One release containing migration 002 + every §5 app change + UI changes.** The pre-start migration runs, then the new app version starts. Between the two, the old app's approvals fail closed (`AI_GATE_SIGNOFF_REQUIRED`), so run it in a maintenance window with approvals paused. Never deploy 002 without the app changes.
6. **Post-deploy.** Run `verify.sh` against a production-like copy, plus the §10 app tests. Monitor `AI_GATE_*` 409 rates.
7. **Rollback.** `DROP TRIGGER trg_gate ON <table>` (operator approval) restores the legacy behaviour. Columns, indexes and the ledger stay (additive, harmless).

## 7. Operator decisions (recorded 2026-12-02; details in §11)

1. **DOPAMS escalation columns:** added (CAV-C03c, `schema-amendments.sql`).
2. **DOPAMS `/legal/mappings/:id/review` column bug:** fixed in FR-001.
3. **`mapping_source` CHECK:** widened to RULE_ENGINE (CAV-C03b); RULE_ENGINE rows are gated.
4. **SM escalations:** gated only when AI-sourced (`sm_alert.escalation_source`, CAV-C03a).
5. **Error codes:** in `contracts/error-taxonomy.yaml` (validator PASS).
6. **Single write path:** `signOffAndApply()` + `legacyStateRegistry` (§4).

## 8. Error cases (API mapping via SU-DB-ERROR-MAPPER)

| Scenario | Code | HTTP (taxonomy) |
|---|---|---|
| Approve without a linked, signed output | `AI_GATE_SIGNOFF_REQUIRED` | 409 |
| Linked output of the wrong type | `AI_GATE_TYPE_MISMATCH` | 409 |
| Output belongs to another row / has no subject | `AI_GATE_SUBJECT_MISMATCH` | 409 |
| Output node does not cover the row's unit | `AI_GATE_UNIT_MISMATCH` | 403 |
| AI row (or open AI escalation) relabelled as officer/SLA-originated | `AI_GATE_ORIGIN_ONE_WAY` | 409 |
| Link cleared or swapped after approval | `AI_GATE_LINK_FROZEN` | 409 |
| Output already used for another approval | `AI_GATE_OUTPUT_CONSUMED` | 409 |
| UPDATE/DELETE on `ai_output_use` | `AI_GATE_USE_APPEND_ONLY` | 409 |
| Basis missing, < 20 or > 4000 characters (request schema) | `VALIDATION_ERROR` | 400 |
| Basis ≥ 20 characters failing the DB word rule | `AI_SIGNOFF_BASIS_INVALID` | 400 |
| Self / out of scope / rank too low | `AI_SIGNOFF_SELF` / `AI_SIGNOFF_OUT_OF_SCOPE` / `AI_SIGNOFF_RANK` | 403 |
| Expired / not pending | `AI_SIGNOFF_EXPIRED` / `AI_SIGNOFF_NOT_PENDING` | 409 |

SU-DB-ERROR-MAPPER extracts the code from the P0001 message prefix and answers with that code's `http_status` from `contracts/error-taxonomy.yaml`. There is no blanket "P0001 → 409".

## 9. Schema grounding (`\d`, fresh build from branch migrations, 2026-12-02)

- **dopams.alert:** `alert_id uuid PK, state_id varchar(64) NOT NULL default 'OPEN', severity, unit_id uuid → organization_unit`. Live, there is **no** `pending_approval`, `escalation_level`, `approved_by` or `escalation_reason`; they are added by CAV-C03c.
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

**DB evidence:** `docs/spec/ap-kavach/data-model/verify.sh`, run from the repo root. It does a clean build from repo migrations plus the artefact DDL, loaded twice. Result 2026-12-02: **135 passed, 0 failed** on two consecutive clean runs; after CAV-C03: **152 passed, 0 failed** on two consecutive clean runs; after Gate C att. 3 (F-002 re-approval + data-plane DDL): **186 passed, 0 failed** on two consecutive clean runs.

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
| CAV-C03 | `cavc03(sm) escalation_source:` pending AI request relabelled SLA / OFFICER, escalated AI alert relabelled OFFICER, relabel in the approving statement, value outside set (all refused); `SLA escalation (request + approve) not gated`, `OFFICER escalation not gated`, `explicit AI escalation still gated`; `RULE_ENGINE` accepted by CHECK, gated (dopams, SM), `RULE_ENGINE->MANUAL relabel` refused, happy path with own output; dopams `escalation request (D-1 columns) not gated`, `escalation approve (D-2) without link` refused, `with own signed output (happy)`, `escalation reject (D-3) not gated` |
| F-002 re-approval | `f002(forensic)`: approve + publish in separate transactions; NEW_VERSION_PUB + edit keep the old link; re-enter PUBLISHED without re-approval refused (CONSUMED); link a new output outside approval refused (FROZEN); swap without re-stamp refused; swap to unsigned / other-subject / other-unit output with re-stamp refused; re-stamp with the old output refused (CONSUMED); clearing the link while re-stamping refused; swap + re-stamp with the fresh signed output succeeds; v2 publish; swap back to the v1 output refused. `f002(sm)`: an SLA escalation step cannot swap in an unsigned output |
| Happy paths | own signed output approves its own row: dopams legal / alert / alert-at-state-node / unocross; forensic legal / finding / two-statement report approve in one transaction; SM alert / next step with fresh output / report / legal; ledger row recorded; linking derives `ai_assisted` |

**App tests the FR-012 build must add** (TS-FR012-INT, per app, against a DB with migration 002):

| Test | Expected |
|---|---|
| Each §5 path's happy flow | Raise → sign (other officer, basis) → approve: 200. Legacy columns set, `ai_signoff` row, `ai_output_use` row, all in one transaction. |
| Approve without basis, or with a 19-character basis | 400 `VALIDATION_ERROR`; no row changed |
| Approve with a 25-character punctuation/digit basis | 400 `AI_SIGNOFF_BASIS_INVALID`; no row changed |
| Approve by the requester | 403 `AI_SIGNOFF_SELF` |
| Approve out of jurisdiction or below rank | 403 `AI_SIGNOFF_OUT_OF_SCOPE` / `AI_SIGNOFF_RANK`; unit not covered → 403 `AI_GATE_UNIT_MISMATCH` |
| Reject | `ai_signoff` REJECT plus the legacy reject state; the row is not approvable afterwards without a new output |
| Forensic `/confirm` | Goes through the gate and sets `state_id='CONFIRMED'` |
| Old one-click call (no decision/basis) | 400 `VALIDATION_ERROR` |
| Same sign-off via generic, federated and legacy endpoint | All three produce the identical `ai_signoff` + legacy state (one code path) |
| Sign an unlinked legacy row through the generic route (by `subjectRef`) | `lazyRaise` + sign + legacy effect commit together; on any failure none of them exist |
| `subject_ref` table missing from the registry | INTERNAL_ERROR before any insert; no `ai_signoff`, no `ai_output` |
| App startup with a `trg_gate` table missing from the registry (or mapped to `'NO_LEGACY_STATE'`) | process exits 1 |
| REJECT | `ai_output_id` unchanged on the legacy row; output status REJECTED |
| dopams `classification_result` sign-off | `ai_signoff` recorded; row unchanged |
| Lint | no `INSERT INTO ai_signoff` outside `packages/ai-signoff` |
| SM SLA-/OFFICER-sourced escalation | Approved without an output; relabel of an open AI escalation → 409 `AI_GATE_ORIGIN_ONE_WAY` |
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

## 11. Operator decisions (2026-12-02)

1. DOPAMS `alert` gets the escalation-approval columns via an additive migration modelled on social_media 051. Modelled in `data-model/schema-amendments.sql` (dopams section, CAV-C03c) and shipped as a DOPAMS migration with FR-012.
2. DOPAMS `/legal/mappings/:id/review` writing non-existent columns is an existing bug, fixed with the FR-001 green baseline.
3. `mapping_source` CHECK in DOPAMS and Social Media is widened (strict superset) to include `RULE_ENGINE`; `RULE_ENGINE` rows are AI-originated and gated.
4. Social Media escalations: add a one-way `escalation_source` (`AI` | `SLA` | `OFFICER`) on `sm_alert`; only AI-sourced escalations are gated, NULL counts as AI. SLA/time-based and officer-initiated escalations are not AI outputs. Implemented in `schema-ai-signoff-links.sql` (CAV-C03a, `gate_alert_escalation_fn`). The one-way rule applies while an escalation is open (pending approval or ESCALATED*): NULL/AI → SLA/OFFICER is refused, including in the approving statement. When no escalation is open, the next request states its own source. This is needed so SLA escalations of legacy (NULL) alerts remain possible; a strict per-row rule would turn every legacy alert's SLA escalation into an AI-gated one.
6. Single write path: every sign-off goes through `signOffAndApply()` with `legacyStateRegistry` (§4).
5. The six `AI_GATE_*` codes are in `contracts/error-taxonomy.yaml` (validator PASS).


## 12. Amendments (operator decisions 2026-12-04, P12 gate)

- **AM-012-L1 (E-1, repair P12-R1).** `lazyRaise` keeps the real requester: the last human `requested_by` of an earlier output for the same `subject_ref`, else the legacy row's own requester/creator column (e.g. `escalated_by`, `created_by`, `requested_by`), and only then `system:<app>:legacy-backfill`. This closes self-approval after expiry (requester waits out the output, then approves the lazily re-raised one). Consequence accepted: the author of a report or draft can never sign it, even if it was never raised through the gate.
- **AM-012-L2 (E-2, repair P12-R5).** A REJECTED AI legal mapping is final in all three apps: it cannot be lazily re-raised and approved (409 `AI_SIGNOFF_NOT_PENDING`). §4.2 "R5 allows a later raise to swap the link" does not apply to rejected legal mappings.
- **E-3 → PPB-003.** Domain apps still accept `Authorization: Bearer` session tokens; refusing them on every domain route is a pre-production blocker, not P12 scope.
- **E-4 → PPB-005.** Social-media `AUTO_ACCEPTED` classifications drive alert auto-creation without sign-off; resolve before production.
- **AM-PPB005 (PPB-005, operator decision 2026-12-06 "Draft alert, needs sign-off").** Amends §2.3 S-11/S-12, §3.2 row "sm classification", §4.3 row `classification_result` (social-media) and §5 row S-11; the sections themselves are not rewritten.
  - **Draft alerts.** An `sm_alert` auto-created from a `classification_result` that is not `REVIEWED` (ingestion `AUTO_ACCEPTED` / `NEEDS_REVIEW`; `POST /classify/content_item/:id`) is still created, so nothing is missed, but as an AI DRAFT: `is_ai_draft = true`, `source_classification_id` = the classification (migration `072_ai_draft_alert.sql`; the database forces the flag on INSERT whenever the linked classification is not `REVIEWED`). At creation the classification's RISK_FLAG output is raised and linked (pattern A, §4.1, `requested_by system:social-media:ingestion | classify`) so it appears in the sign-off queues; a raise failure keeps the alert and the sign-off raises lazily.
  - **Nothing can act on a draft.** API: assign/acknowledge, escalate (action, transition, request, approve, reject, AUTO_ESCALATE sign-off), share, dismiss, false-positive, convert-to-case, `POST /cases` with `alertId`, export and platform-cooperation requests → 409 `AI_GATE_SIGNOFF_REQUIRED` with an `aiDraft` body (existing code; no taxonomy change); `GET /alerts/:id/transitions` offers none; the SLA auto-escalation and the SIEM high-severity forwarder skip drafts (forwarded after sign-off). Database (`trg_sm_alert_ai_draft`, `trg_ai_draft_ref` on `case_record`, `alert_share`, `platform_preservation_request`): while a draft, `state_id`, `assigned_to`, `pending_approval`, `escalation_level`, `escalation_source`, `approved_by`, `false_positive_by` and the link are frozen, and nothing may reference it, P0001 `AI_GATE_SIGNOFF_REQUIRED`. Evidence capture, notes, translation, re-scoring and legal-suggestion raises stay allowed (they do not act on the alert).
  - **The existing sign-off path resolves it.** §4.3 `classification_result` (social-media) is amended: SIGNED_CONCUR → `review_status = REVIEWED` (unchanged) **and** the classification's open draft alerts become normal alerts (`is_ai_draft = false`, `ai_draft_resolution = SIGNED_OFF`, resolved by/at), same transaction; REJECTED → the classification keeps its legacy state (unchanged) **and** its open draft alerts are `DISMISSED` with the basis as `ai_draft_resolution_reason` (`ai_draft_resolution = REJECTED`; final — the row stays a draft and can never be acted on). One `audit_log` row per alert (event types AI_DRAFT_SIGNED_OFF and AI_DRAFT_REJECTED). Callers: the new thin wrapper `POST /api/v1/alerts/:id/ai-draft/signoff` (API-LEG-020) and the generic API-SIGN-003 / API-SIGN-006 (federated queue). The database permits the promotion only when the classification is `REVIEWED`, and the dismissal only when its linked output is `REJECTED`.
  - **Signer.** SR-SIGNER as for any RISK_FLAG (min rank 3). Ingestion classifications are on `content_item`, which has no unit (§3.2 unit rule), so their output sits at the state node `ap` and needs a state-level signer. Recorded as a residual for the operator: mapping content to a unit would need a gate (`ai_gate_entity_unit`) amendment.
  - **Pre-existing alerts.** The migration links every alert whose content item has a non-REVIEWED classification; those still open (not CONVERTED_TO_CASE / CLOSED_NO_ACTION / CLOSED_ACTIONED / FALSE_POSITIVE / DISMISSED / CLOSED / RESOLVED) become drafts awaiting sign-off (the safe default); closed ones are linked only. No state, assignment or escalation column is changed and nothing is deleted.
  - **REVIEWED classifications** create normal alerts and behave as before. Tests: `apps/social-media-api/src/__tests__/ai-draft-alert.test.ts`, `apps/social-media-ui/src/__tests__/ai-draft.test.ts`.
