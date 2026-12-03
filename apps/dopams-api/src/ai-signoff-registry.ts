/**
 * DOPAMS legacyStateRegistry (LLD FR-012-legacy §4.3 dopams rows; SU-AI-SIGNOFF v6 LegacyStateHandler).
 *
 * One handler per table carrying trg_gate in the dopams DB: alert, escalation_request, legal_mapping, unocross_draft,
 * classification_result. Every approving apply() sets ai_output_id = ctx.outputId in the SAME statement as the
 * approval stamp / state entry (or immediately before the workflow transition that enters the approved state, both
 * inside the sign-off transaction), so trg_gate checks and consumes the output just signed. REJECT never touches
 * ai_output_id. lazyRaise() raises with requested_by = the subject's last human requester (else system:dopams:legacy-backfill) and links only while the row is not
 * approved (§4.1). These handlers run ONLY inside signOffAndApply().
 */
import type { PoolClient } from "pg";
import {
  SIGNOFF_HTTP,
  dbContentHash,
  lazyRaiseRequester,
  nodePathForUnit,
  parentNodePathForUnit,
  raiseOutput,
  signoffError,
  type LegacyStateHandler,
  type LegacyStateRegistry,
} from "@puda/ai-signoff";
import { executeTransition } from "./workflow-bridge";

const APP = "dopams" as const;
const MODEL_LEGACY = "legacy:dopams";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Ctx = Parameters<LegacyStateHandler["apply"]>[3];

function pkOrNotFound(pk: string): string {
  if (!UUID_RE.test(pk)) throw signoffError("NOT_FOUND");
  return pk;
}

/** Local account of the signer's platform username (approved_by / confirmed_by are uuid FKs to user_account). */
export async function localUserId(client: Pick<PoolClient, "query">, username: string): Promise<string | null> {
  const r = await client.query(`SELECT user_id FROM user_account WHERE username = $1 LIMIT 1`, [username]);
  return (r.rows[0]?.user_id as string | undefined) ?? null;
}

/** Node of a polymorphic entity (legal_mapping / classification_result) — same resolution as trg_gate (R2). */
export async function entityNodePath(client: Pick<PoolClient, "query">, entityType: string, entityId: string): Promise<string> {
  const r = await client.query(`SELECT ai_gate_entity_unit($1, $2::uuid) AS u`, [entityType, entityId]);
  return nodePathForUnit(client, (r.rows[0]?.u as string | null) ?? null);
}

/** Common ancestor of the linked subjects' unit paths; 'ap' when any subject has no mapped unit (R2). */
export async function unocrossNodePath(client: Pick<PoolClient, "query">, draftId: string): Promise<string> {
  const r = await client.query(
    `SELECT bool_or(ou.hierarchy_path IS NULL) AS any_null, lca(array_agg(DISTINCT ou.hierarchy_path) FILTER (WHERE ou.hierarchy_path IS NOT NULL))::text AS anc,
            count(DISTINCT ou.hierarchy_path) AS n,
            (array_agg(ou.hierarchy_path::text) FILTER (WHERE ou.hierarchy_path IS NOT NULL))[1] AS one
       FROM unocross_draft d
       CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(d.linked_subjects) = 'array' THEN d.linked_subjects ELSE '[]' END) s(id)
       LEFT JOIN subject_profile sp ON sp.subject_id::text = s.id
       LEFT JOIN organization_unit ou ON ou.unit_id = sp.unit_id
      WHERE d.draft_id = $1::uuid`,
    [draftId],
  );
  const row = r.rows[0];
  if (!row || row.any_null || Number(row.n) === 0) return "ap";
  // lca() of a single path returns its parent; a single unit is covered by its own path
  if (Number(row.n) === 1) return row.one as string;
  return (row.anc as string | null) || "ap";
}

/**
 * Workflow transition on the sign-off client. The engine swallows DB errors into {success:false, error: message};
 * a gate refusal (P0001 'AI_GATE_*: …') is turned back into its taxonomy code so the sign-off rolls back with it.
 */
export async function transitionOrThrow(
  client: PoolClient,
  entityId: string,
  entityType: string,
  transitionId: string,
  actorUserId: string,
  actorRoles: string[],
  remarks?: string,
): Promise<string> {
  const res = await executeTransition(entityId, entityType, transitionId, actorUserId, "OFFICER", actorRoles, remarks, undefined, client);
  if (res.success) return res.newStateId ?? "";
  const err = res.error ?? "";
  if (err === "ENTITY_NOT_FOUND") throw signoffError("NOT_FOUND");
  if (err === "TRANSITION_NOT_FOUND" || err === "INVALID_STATE") throw signoffError(err);
  if (err === "UNAUTHORIZED_ROLE" || err === "UNAUTHORIZED_ACTOR_TYPE" || err === "INVALID_TRIGGER") throw signoffError("FORBIDDEN");
  const code = err.split(":")[0].trim();
  if (/^[A-Z_]+$/.test(code) && SIGNOFF_HTTP[code] !== undefined) throw signoffError(code);
  throw signoffError("INTERNAL_ERROR");
}

/**
 * A row that is approved AND linked to an output that was already signed has had its gated approval: there is nothing
 * pending to sign (a concurrent or repeated approve gets 409 AI_SIGNOFF_NOT_PENDING instead of a second approval).
 * Rows approved before migration 002 (link NULL) may still be signed retroactively (lazy raise without linking).
 */
async function refuseIfAlreadySigned(client: Pick<PoolClient, "query">, approved: boolean, linkId: string | null | undefined): Promise<void> {
  if (!approved || !linkId) return;
  const r = await client.query(`SELECT status FROM ai_output WHERE output_id = $1::uuid`, [linkId]);
  const st = r.rows[0]?.status as string | undefined;
  if (st === "SIGNED_CONCUR" || st === "SIGNED_MODIFIED") throw signoffError("AI_SIGNOFF_NOT_PENDING");
}

async function signerLocalId(client: PoolClient, ctx: Ctx): Promise<string> {
  const id = await localUserId(client, ctx.signer.userId);
  if (!id) throw signoffError("FORBIDDEN", "No local account for the signer");
  return id;
}

// ── alert (ESCALATION) — D-2 / D-3 / D-4 / D-5 ─────────────────────────────────────────────────────────────────
export const alertHandler: LegacyStateHandler = {
  table: "alert",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT alert_id, unit_id, state_id, pending_approval, escalation_reason, escalation_level, ai_output_id, approval_requested_by FROM alert WHERE alert_id = $1::uuid FOR UPDATE`,
      [pkOrNotFound(pk)],
    );
    const a = r.rows[0];
    if (!a) throw signoffError("NOT_FOUND");
    const approved = typeof a.state_id === "string" && a.state_id.startsWith("ESCALATED");
    if (!a.pending_approval) await refuseIfAlreadySigned(client, approved, a.ai_output_id);
    const nodePath = a.pending_approval ? await parentNodePathForUnit(client, a.unit_id) : await nodePathForUnit(client, a.unit_id);
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "ESCALATION",
      subjectRef: `alert:${pk}`,
      nodePath,
      payload: { alertId: pk, reason: a.escalation_reason ?? null, fromUnitId: a.unit_id ?? null, toUnitId: a.unit_id ?? null, level: Number(a.escalation_level ?? 0) + 1 },
      modelRef: MODEL_LEGACY,
      // security repair P12-R1: the expired request's officer stays the requester (no self-approval after expiry)
      requestedBy: await lazyRaiseRequester(client, APP, `alert:${pk}`, a.pending_approval ? a.approval_requested_by : null),
    });
    if (!approved) await client.query(`UPDATE alert SET ai_output_id = $1::uuid WHERE alert_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply(client, pk, outcome, ctx) {
    const extra = (ctx.extra ?? {}) as { mode?: string; transitionId?: string; actorRoles?: string[]; remarks?: string; severity?: string; assignTo?: string | null };
    const uid = await signerLocalId(client, ctx);
    if (outcome === "REJECTED") {
      if (extra.mode === "action" || extra.mode === "transition") {
        const r = await client.query(`SELECT state_id, pending_approval FROM alert WHERE alert_id = $1::uuid`, [pk]);
        return { state_id: r.rows[0]?.state_id ?? null, rejected: true };
      }
      // D-3: the existing reject UPDATE (not gated, recorded); ai_output_id unchanged
      const r = await client.query(
        `UPDATE alert SET pending_approval = FALSE, approved_by = $2::uuid, approved_at = NOW(), updated_at = NOW()
          WHERE alert_id = $1::uuid AND pending_approval = TRUE RETURNING state_id, pending_approval, escalation_level`,
        [pk, uid],
      );
      if (!r.rows[0]) throw signoffError("NOT_FOUND", "No pending escalation found");
      return r.rows[0];
    }
    if (extra.mode === "transition") {
      // D-5: link (row not approved yet), then the workflow ESCALATE on the same client — the transition's state entry
      // is the gated approval event that consumes the output.
      await client.query(`UPDATE alert SET ai_output_id = $1::uuid WHERE alert_id = $2::uuid`, [ctx.outputId, pk]);
      const newStateId = await transitionOrThrow(client, pk, "dopams_alert", String(extra.transitionId), uid, extra.actorRoles ?? [], extra.remarks);
      return { state_id: newStateId };
    }
    if (extra.mode === "action") {
      // D-4: the existing ESCALATE action UPDATE, link in the same statement; never from ESCALATED (§3.3 residual)
      const r = await client.query(
        `UPDATE alert SET ai_output_id = $1::uuid, severity = $2, assigned_to = $3::uuid, state_id = 'ESCALATED',
                updated_at = NOW(), row_version = row_version + 1
          WHERE alert_id = $4::uuid AND state_id NOT LIKE 'ESCALATED%' RETURNING state_id, severity`,
        [ctx.outputId, extra.severity ?? "HIGH", extra.assignTo ?? null, pk],
      );
      if (!r.rows[0]) throw signoffError("CONFLICT", "Alert is already escalated");
      return r.rows[0];
    }
    // D-2: approve the pending escalation request
    const r = await client.query(
      `UPDATE alert SET ai_output_id = $1::uuid, pending_approval = FALSE, state_id = 'ESCALATED',
              escalation_level = COALESCE(escalation_level, 0) + 1,
              approved_by = $2::uuid, approved_at = NOW(), updated_at = NOW()
        WHERE alert_id = $3::uuid AND pending_approval = TRUE RETURNING state_id, pending_approval, escalation_level`,
      [ctx.outputId, uid, pk],
    );
    if (!r.rows[0]) throw signoffError("NOT_FOUND", "No pending escalation found");
    return r.rows[0];
  },
};

// ── escalation_request (ESCALATION; no writer today — gated so it is no side door) ─────────────────────────────
export const escalationRequestHandler: LegacyStateHandler = {
  table: "escalation_request",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT e.escalation_id, e.status, e.reason, e.alert_id, e.ai_output_id, e.requested_by, COALESCE(e.unit_id, a.unit_id) AS unit_id
         FROM escalation_request e LEFT JOIN alert a ON a.alert_id = e.alert_id WHERE e.escalation_id = $1::uuid FOR UPDATE OF e`,
      [pkOrNotFound(pk)],
    );
    const e = r.rows[0];
    if (!e) throw signoffError("NOT_FOUND");
    await refuseIfAlreadySigned(client, e.status === "APPROVED", e.ai_output_id);
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "ESCALATION",
      subjectRef: `escalation_request:${pk}`,
      nodePath: await nodePathForUnit(client, e.unit_id),
      payload: { alertId: e.alert_id, reason: e.reason ?? null, fromUnitId: e.unit_id ?? null, toUnitId: e.unit_id ?? null, level: null },
      modelRef: MODEL_LEGACY,
      requestedBy: await lazyRaiseRequester(client, APP, `escalation_request:${pk}`, e.requested_by),
    });
    if (e.status !== "APPROVED") await client.query(`UPDATE escalation_request SET ai_output_id = $1::uuid WHERE escalation_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply(client, pk, outcome, ctx) {
    const uid = await signerLocalId(client, ctx);
    const r =
      outcome === "REJECTED"
        ? await client.query(
            `UPDATE escalation_request SET status = 'REJECTED', approved_by = $2::uuid, decision_reason = $3, updated_at = NOW()
              WHERE escalation_id = $1::uuid RETURNING status`,
            [pk, uid, ctx.basis],
          )
        : await client.query(
            `UPDATE escalation_request SET ai_output_id = $1::uuid, status = 'APPROVED', approved_by = $2::uuid, decision_reason = $3, updated_at = NOW()
              WHERE escalation_id = $4::uuid RETURNING status`,
            [ctx.outputId, uid, ctx.basis, pk],
          );
    if (!r.rows[0]) throw signoffError("NOT_FOUND");
    return r.rows[0];
  },
};

// ── legal_mapping (LEGAL_SECTION_SUGGESTION) — D-7 / D-8 ─────────────────────────────────────────────────────────
async function legalPayload(client: Pick<PoolClient, "query">, pk: string, lock = false) {
  const r = await client.query(
    `SELECT lm.mapping_id, lm.entity_type, lm.entity_id, lm.statute_id, lm.provision_code, lm.confidence, lm.rationale_text,
            lm.mapping_source, lm.confirmed, lm.reviewer_status, lm.ai_output_id, sl.act_name, sl.section
       FROM legal_mapping lm LEFT JOIN statute_library sl ON sl.statute_id = lm.statute_id WHERE lm.mapping_id = $1::uuid${lock ? " FOR UPDATE OF lm" : ""}`,
    [pk],
  );
  return r.rows[0] as Record<string, any> | undefined;
}

export function legalSuggestionPayload(m: Record<string, any>) {
  return {
    statuteId: m.statute_id,
    actName: m.act_name ?? null,
    section: m.section ?? null,
    provisionCode: m.provision_code ?? null,
    confidence: m.confidence === null || m.confidence === undefined ? null : Number(m.confidence),
    rationale: m.rationale_text ?? null,
    entityType: m.entity_type,
    entityId: m.entity_id,
  };
}

export const legalMappingHandler: LegacyStateHandler = {
  table: "legal_mapping",
  modifyAllowed: true,
  async lazyRaise(client, pk) {
    // lock the row: a concurrent approve waits here and then sees the committed approval (AI_SIGNOFF_NOT_PENDING)
    const m = await legalPayload(client, pkOrNotFound(pk), true);
    if (!m) throw signoffError("NOT_FOUND");
    if (m.mapping_source === "MANUAL") throw signoffError("CONFLICT", "An officer-authored mapping needs no sign-off");
    const approved = m.confirmed === true || m.reviewer_status === "APPROVED";
    // security repair P12-R5: a REJECTED AI mapping is decided — it cannot be re-raised and approved (forensic/sm parity)
    if (m.reviewer_status === "REJECTED") throw signoffError("AI_SIGNOFF_NOT_PENDING");
    await refuseIfAlreadySigned(client, approved, m.ai_output_id);
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "LEGAL_SECTION_SUGGESTION",
      subjectRef: `legal_mapping:${pk}`,
      nodePath: await entityNodePath(client, m.entity_type, m.entity_id),
      payload: legalSuggestionPayload(m),
      modelRef: MODEL_LEGACY,
      requestedBy: await lazyRaiseRequester(client, APP, `legal_mapping:${pk}`),
    });
    if (!approved) await client.query(`UPDATE legal_mapping SET ai_output_id = $1::uuid WHERE mapping_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply(client, pk, outcome, ctx) {
    const uid = await signerLocalId(client, ctx);
    const extra = (ctx.extra ?? {}) as { basisAsRationale?: boolean };
    const rationale = extra.basisAsRationale ? ctx.basis : null;
    if (outcome === "REJECTED") {
      const r = await client.query(
        `UPDATE legal_mapping SET reviewer_status = 'REJECTED', reviewed_by = $2::uuid, reviewed_at = NOW(),
                rationale_text = COALESCE($3, rationale_text)
          WHERE mapping_id = $1::uuid RETURNING mapping_id, reviewer_status, confirmed, ai_output_id`,
        [pk, uid, rationale],
      );
      if (!r.rows[0]) throw signoffError("NOT_FOUND");
      return r.rows[0];
    }
    let statuteId: string | null = null;
    let provisionCode: string | null = null;
    if (outcome === "SIGNED_MODIFIED") {
      const mp = (ctx.modifiedPayload ?? {}) as { statuteId?: unknown; provisionCode?: unknown };
      if (typeof mp.statuteId !== "string" || !UUID_RE.test(mp.statuteId)) {
        throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId must be a statute id");
      }
      const s = await client.query(`SELECT statute_id, section FROM statute_library WHERE statute_id = $1::uuid AND is_active = true`, [mp.statuteId]);
      if (!s.rows[0]) throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId is not an active statute");
      statuteId = s.rows[0].statute_id;
      provisionCode = typeof mp.provisionCode === "string" && mp.provisionCode.length <= 100 ? mp.provisionCode : s.rows[0].section ?? null;
    }
    const r = await client.query(
      `UPDATE legal_mapping SET ai_output_id = $1::uuid, confirmed = true, confirmed_by = $2::uuid, confirmed_at = NOW(),
              reviewer_status = 'APPROVED', reviewed_by = $2::uuid, reviewed_at = NOW(),
              rationale_text = COALESCE($3, rationale_text),
              statute_id = COALESCE($4::uuid, statute_id),
              provision_code = CASE WHEN $4::uuid IS NULL THEN provision_code ELSE $5 END
        WHERE mapping_id = $6::uuid AND reviewer_status IS DISTINCT FROM 'REJECTED'
        RETURNING mapping_id, statute_id, provision_code, reviewer_status, confirmed, ai_output_id`,
      [ctx.outputId, uid, rationale, statuteId, provisionCode, pk],
    );
    if (!r.rows[0]) throw signoffError("CONFLICT", "Mapping is not in an approvable state");
    return r.rows[0];
  },
};

// ── unocross_draft (DRAFTED_DOCUMENT) — D-12 ────────────────────────────────────────────────────────────────────
export async function unocrossPayload(client: Pick<PoolClient, "query">, pk: string) {
  const r = await client.query(`SELECT template_id, content_jsonb FROM unocross_draft WHERE draft_id = $1::uuid`, [pk]);
  const d = r.rows[0];
  if (!d) return null;
  return {
    contentHash: await dbContentHash(client, "unocross_draft", "content_jsonb", "draft_id", pk),
    title: (d.content_jsonb?.templateName as string | undefined) ?? null,
    templateId: d.template_id ?? null,
  };
}

export const unocrossDraftHandler: LegacyStateHandler = {
  table: "unocross_draft",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(`SELECT state_id, approved_by, approved_at, ai_output_id, created_by FROM unocross_draft WHERE draft_id = $1::uuid FOR UPDATE`, [pkOrNotFound(pk)]);
    const d = r.rows[0];
    if (!d) throw signoffError("NOT_FOUND");
    const approved = d.state_id === "APPROVED" || d.approved_by !== null || d.approved_at !== null;
    await refuseIfAlreadySigned(client, approved, d.ai_output_id);
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "DRAFTED_DOCUMENT",
      subjectRef: `unocross_draft:${pk}`,
      nodePath: await unocrossNodePath(client, pk),
      payload: (await unocrossPayload(client, pk)) ?? {},
      modelRef: MODEL_LEGACY,
      requestedBy: await lazyRaiseRequester(client, APP, `unocross_draft:${pk}`, d.created_by),
    });
    if (!approved) await client.query(`UPDATE unocross_draft SET ai_output_id = $1::uuid WHERE draft_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async contentHashCheck(client, pk, payload) {
    const h = await dbContentHash(client, "unocross_draft", "content_jsonb", "draft_id", pk);
    return h !== null && (payload as { contentHash?: unknown }).contentHash === h;
  },
  async apply(client, pk, outcome, ctx) {
    const uid = await signerLocalId(client, ctx);
    const r =
      outcome === "REJECTED"
        ? await client.query(
            `UPDATE unocross_draft SET state_id = 'REJECTED', rejection_reason = $2, updated_at = NOW()
              WHERE draft_id = $1::uuid AND state_id = 'PENDING_APPROVAL' RETURNING state_id`,
            [pk, ctx.basis],
          )
        : await client.query(
            `UPDATE unocross_draft SET ai_output_id = $1::uuid, state_id = 'APPROVED', approved_by = $2::uuid, approved_at = NOW(), updated_at = NOW()
              WHERE draft_id = $3::uuid AND state_id = 'PENDING_APPROVAL' RETURNING state_id`,
            [ctx.outputId, uid, pk],
          );
    if (!r.rows[0]) throw signoffError("INVALID_STATE", "Only PENDING_APPROVAL drafts can be approved/rejected");
    return { ...r.rows[0], newState: r.rows[0].state_id };
  },
};

// ── classification_result (RISK_FLAG; no approval or reliance state — §4.3: the sign-off is recorded only) ───────
export const classificationHandler: LegacyStateHandler = {
  table: "classification_result",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT entity_type, entity_id, category, risk_score, risk_factors FROM classification_result WHERE classification_id = $1::uuid FOR UPDATE`,
      [pkOrNotFound(pk)],
    );
    const c = r.rows[0];
    if (!c) throw signoffError("NOT_FOUND");
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "RISK_FLAG",
      subjectRef: `classification_result:${pk}`,
      nodePath: await entityNodePath(client, c.entity_type, c.entity_id),
      payload: { entityType: c.entity_type, entityId: c.entity_id, category: c.category, riskScore: c.risk_score === null ? null : Number(c.risk_score), factors: c.risk_factors ?? [] },
      modelRef: MODEL_LEGACY,
      requestedBy: await lazyRaiseRequester(client, APP, `classification_result:${pk}`),
    });
    await client.query(`UPDATE classification_result SET ai_output_id = $1::uuid WHERE classification_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply() {
    return {};
  },
};

export const DOPAMS_LEGACY_REGISTRY: LegacyStateRegistry = {
  alert: alertHandler,
  escalation_request: escalationRequestHandler,
  legal_mapping: legalMappingHandler,
  unocross_draft: unocrossDraftHandler,
  classification_result: classificationHandler,
};
