/**
 * Social Media legacyStateRegistry (LLD FR-012-legacy §4.3 rows legal_mapping, classification_result, report_instance,
 * sm_alert; §5.1 payloads; SU-AI-SIGNOFF v6 LegacyStateHandler).
 *
 * Every handler runs INSIDE signOffAndApply's transaction on its client. Every approving apply sets
 * ai_output_id = ctx.outputId in the same UPDATE as the approval stamp / state change (R5: the only statement allowed to
 * swap the link of an approved row), so trg_gate checks the freshly signed output there. REJECT never touches the link.
 * lazyRaise raises with requested_by system:social-media:legacy-backfill and links only while the row is not approved.
 */
import type { PoolClient } from "pg";
import {
  SignoffError,
  dbContentHash,
  lazyRaiseRequester,
  nodePathForUnit,
  raiseOutput,
  signoffError,
  type LegacyStateHandler,
  type LegacyStateRegistry,
} from "@puda/ai-signoff";
import { executeTransition } from "./workflow-bridge";
import { resolveDraftAlerts } from "./services/ai-draft-alert";

const APP = "social-media" as const;
const MODEL_REF = "legacy:social-media";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LocalActor {
  userId: string;
  roles: string[];
}

/** The signer's local account (by platform username, LLD FR-012 D-1) and its role keys (workflow guards). */
export async function localActor(client: Pick<PoolClient, "query">, username: string): Promise<LocalActor> {
  const r = await client.query(
    `SELECT u.user_id, COALESCE(array_agg(r.role_key) FILTER (WHERE r.role_key IS NOT NULL), '{}') AS roles
       FROM user_account u LEFT JOIN user_role ur ON ur.user_id = u.user_id LEFT JOIN role r ON r.role_id = ur.role_id
      WHERE lower(u.username) = lower($1) AND u.is_active IS NOT FALSE
      GROUP BY u.user_id LIMIT 1`,
    [username],
  );
  if (!r.rows[0]) throw signoffError("FORBIDDEN", "No local account for the signer");
  return { userId: r.rows[0].user_id, roles: r.rows[0].roles as string[] };
}

const P0001_PREFIX = /^(AI_GATE_[A-Z_]+|AI_SIGNOFF_[A-Z_]+|AUDIT_APPEND_ONLY)\b/;

/**
 * executeTransition on the sign-off client (one transaction with the sign-off). The engine reports failures as
 * results: gate / sign-off trigger messages are re-thrown as P0001 (mapped by SU-DB-ERROR-MAPPER), engine codes as
 * their taxonomy codes; the caller's transaction then rolls back.
 */
export async function transitionOrThrow(
  client: PoolClient,
  entityId: string,
  entityType: "sm_alert" | "sm_report",
  transitionId: string,
  actor: LocalActor,
  remarks?: string,
): Promise<string> {
  const res = await executeTransition(entityId, entityType, transitionId, actor.userId, "OFFICER", actor.roles, remarks, undefined, client);
  if (res.success) return res.newStateId as string;
  const err = res.error ?? "TRANSITION_FAILED";
  if (P0001_PREFIX.test(err)) throw Object.assign(new Error(err), { code: "P0001" });
  if (err === "ENTITY_NOT_FOUND") throw signoffError("NOT_FOUND");
  if (err === "TRANSITION_NOT_FOUND" || err === "INVALID_STATE") throw signoffError(err);
  if (/GUARD|ROLE|ACTOR/.test(err)) throw signoffError("FORBIDDEN", "Your role may not perform this transition");
  throw new SignoffError("CONFLICT", 409, "The transition could not be applied");
}

/** Node of an entity of the polymorphic legal_mapping / classification_result rows (gate ai_gate_entity_unit). */
async function entityNodePath(client: Pick<PoolClient, "query">, entityType: string, entityId: string): Promise<string> {
  const r = await client.query(`SELECT COALESCE(ai_gate_unit_path(ai_gate_entity_unit($1, $2::uuid))::text, 'ap') AS p`, [entityType, entityId]);
  return r.rows[0]?.p || "ap";
}

/**
 * Node an sm_alert escalation output must sit at: the PARENT unit's path when the unit has a parent (S-3 moves the
 * alert there and the parent path also covers the unit itself), else the unit's own path; 'ap' when unmapped (R2).
 */
export async function alertEscalationNode(client: Pick<PoolClient, "query">, unitId: string | null): Promise<string> {
  if (!unitId) return "ap";
  const r = await client.query(
    `SELECT u.parent_unit_id, p.hierarchy_path::text AS parent_path, u.hierarchy_path::text AS own_path
       FROM organization_unit u LEFT JOIN organization_unit p ON p.unit_id = u.parent_unit_id WHERE u.unit_id = $1::uuid`,
    [unitId],
  );
  const row = r.rows[0];
  if (!row) return "ap";
  if (row.parent_unit_id) return row.parent_path || "ap";
  return row.own_path || "ap";
}

function isEscalatedState(state: string | null | undefined): boolean {
  return typeof state === "string" && state.startsWith("ESCALATED");
}

// ── legal_mapping (LEGAL_SECTION_SUGGESTION; S-7, S-8, S-10) ────────────────────────────────────────────────────────

/** §5.1 payload of a legal suggestion row. */
export async function legalPayload(client: Pick<PoolClient, "query">, mappingId: string) {
  const r = await client.query(
    `SELECT lm.mapping_id, lm.entity_type, lm.entity_id, lm.statute_id, lm.provision_code, lm.confidence, lm.rationale_text,
            sl.act_name, sl.section
       FROM legal_mapping lm LEFT JOIN statute_library sl ON sl.statute_id = lm.statute_id WHERE lm.mapping_id = $1::uuid`,
    [mappingId],
  );
  const m = r.rows[0];
  if (!m) return null;
  return {
    row: m,
    payload: {
      statuteId: m.statute_id,
      actName: m.act_name ?? null,
      section: m.section ?? null,
      ...(m.provision_code ? { provisionCode: m.provision_code } : {}),
      confidence: m.confidence !== null && m.confidence !== undefined ? Number(m.confidence) : null,
      ...(m.rationale_text ? { rationale: m.rationale_text } : {}),
      entityType: m.entity_type,
      entityId: m.entity_id,
    },
  };
}

/** Pattern A for one AUTO / RULE_ENGINE row (S-10): raise + link in the caller's transaction. */
export async function raiseLegalSuggestion(client: PoolClient, mappingId: string, requestedBy: string): Promise<string> {
  const p = await legalPayload(client, mappingId);
  if (!p) throw signoffError("NOT_FOUND");
  const { outputId } = await raiseOutput(client, {
    app: APP,
    outputType: "LEGAL_SECTION_SUGGESTION",
    subjectRef: `legal_mapping:${mappingId}`,
    nodePath: await entityNodePath(client, p.row.entity_type, p.row.entity_id),
    payload: p.payload,
    explanation: { rationale: p.row.rationale_text ?? null },
    modelRef: MODEL_REF,
    requestedBy,
  });
  await client.query(`UPDATE legal_mapping SET ai_output_id = $1::uuid WHERE mapping_id = $2::uuid`, [outputId, mappingId]);
  return outputId;
}

const legalMappingHandler: LegacyStateHandler = {
  table: "legal_mapping",
  modifyAllowed: true,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT mapping_source, ai_output_id, confirmed, reviewer_status FROM legal_mapping WHERE mapping_id = $1::uuid FOR UPDATE`,
      [pk],
    );
    const row = r.rows[0];
    if (!row) throw signoffError("NOT_FOUND");
    if (row.mapping_source === "MANUAL" && !row.ai_output_id) throw signoffError("NOT_FOUND", "The mapping is officer-authored, not an AI suggestion");
    if (row.confirmed === true || row.reviewer_status === "APPROVED" || row.reviewer_status === "REJECTED") {
      throw signoffError("AI_SIGNOFF_NOT_PENDING");
    }
    return raiseLegalSuggestion(client, pk, await lazyRaiseRequester(client, APP, `legal_mapping:${pk}`));
  },
  async apply(client, pk, outcome, ctx) {
    const actor = await localActor(client, ctx.signer.userId);
    if (outcome === "REJECTED") {
      const r = await client.query(
        `UPDATE legal_mapping SET reviewer_status = 'REJECTED', reviewed_by = $2::uuid, reviewed_at = NOW(),
                rationale_text = COALESCE(rationale_text || ' | ', '') || 'Review: ' || $3
          WHERE mapping_id = $1::uuid AND confirmed IS NOT TRUE AND reviewer_status IS DISTINCT FROM 'APPROVED'
          RETURNING mapping_id, reviewer_status, confirmed, statute_id, ai_output_id`,
        [pk, actor.userId, ctx.basis],
      );
      if (!r.rows[0]) throw signoffError("AI_SIGNOFF_NOT_PENDING");
      return r.rows[0];
    }
    // MODIFY (§5.1): one replacement section — statuteId; provision_code follows the statute.
    let statuteId: string | null = null;
    if (ctx.decision === "MODIFY") {
      const sid = (ctx.modifiedPayload as { statuteId?: unknown } | undefined)?.statuteId;
      if (typeof sid !== "string" || !UUID_RE.test(sid)) throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId must be a statute id");
      const s = await client.query(`SELECT statute_id FROM statute_library WHERE statute_id = $1::uuid AND is_active = true`, [sid]);
      if (!s.rows[0]) throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId is not an active statute");
      statuteId = sid;
    }
    const r = await client.query(
      `UPDATE legal_mapping lm SET ai_output_id = $2::uuid, confirmed = TRUE, confirmed_by = $3::uuid, confirmed_at = NOW(),
              reviewer_status = 'APPROVED', reviewed_by = $3::uuid, reviewed_at = NOW(),
              rationale_text = COALESCE(lm.rationale_text || ' | ', '') || 'Review: ' || $4,
              statute_id = COALESCE($5::uuid, lm.statute_id),
              provision_code = CASE WHEN $5::uuid IS NULL THEN lm.provision_code
                                    ELSE (SELECT section FROM statute_library WHERE statute_id = $5::uuid) END
        WHERE lm.mapping_id = $1::uuid AND lm.confirmed IS NOT TRUE AND lm.reviewer_status IS DISTINCT FROM 'APPROVED'
          AND lm.reviewer_status IS DISTINCT FROM 'REJECTED'
        RETURNING mapping_id, reviewer_status, confirmed, statute_id, ai_output_id`,
      [pk, ctx.outputId, actor.userId, ctx.basis, statuteId],
    );
    if (!r.rows[0]) throw signoffError("AI_SIGNOFF_NOT_PENDING");
    return r.rows[0];
  },
};

// ── classification_result (RISK_FLAG; S-11 — REVIEWED by sign-off; AM-PPB005 resolves its AI-draft alerts) ─────────────────────────────────────────────

const classificationHandler: LegacyStateHandler = {
  table: "classification_result",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT classification_id, entity_type, entity_id, category, risk_score, risk_factors, review_status, ai_output_id,
              classified_by_llm, classified_by
         FROM classification_result WHERE classification_id = $1::uuid FOR UPDATE`,
      [pk],
    );
    const c = r.rows[0];
    if (!c) throw signoffError("NOT_FOUND");
    const ai = c.classified_by_llm !== false || c.classified_by === null || c.classified_by === "SYSTEM" || c.ai_output_id !== null;
    if (!ai) throw signoffError("NOT_FOUND", "The classification is officer-authored");
    if (c.review_status === "REVIEWED") throw signoffError("AI_SIGNOFF_NOT_PENDING");
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "RISK_FLAG",
      subjectRef: `classification_result:${pk}`,
      nodePath: await entityNodePath(client, c.entity_type, c.entity_id),
      payload: {
        entityType: c.entity_type,
        entityId: c.entity_id,
        category: c.category ?? null,
        riskScore: c.risk_score !== null ? Number(c.risk_score) : null,
        factors: c.risk_factors ?? [],
      },
      modelRef: MODEL_REF,
      requestedBy: await lazyRaiseRequester(client, APP, `classification_result:${pk}`),
    });
    await client.query(`UPDATE classification_result SET ai_output_id = $1::uuid WHERE classification_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply(client, pk, outcome, ctx) {
    if (outcome === "REJECTED") {
      // AM-PPB005: the classification keeps its legacy state; its open AI-draft alerts are dismissed with the basis
      const open = await client.query(
        `SELECT 1 FROM sm_alert WHERE source_classification_id = $1::uuid AND is_ai_draft AND ai_draft_resolution IS NULL LIMIT 1`,
        [pk],
      );
      if (!open.rows[0]) return {};
      const rejector = await localActor(client, ctx.signer.userId);
      const dismissed = await resolveDraftAlerts(client, pk, "REJECTED", rejector.userId, ctx.basis);
      return { classification_id: pk, dismissedAlertIds: dismissed };
    }
    const actor = await localActor(client, ctx.signer.userId);
    const r = await client.query(
      `UPDATE classification_result SET ai_output_id = $2::uuid, review_status = 'REVIEWED', reviewed_by = $3::uuid, reviewed_at = NOW(),
              updated_at = NOW()
        WHERE classification_id = $1::uuid AND review_status IS DISTINCT FROM 'REVIEWED'
        RETURNING classification_id, review_status, ai_output_id`,
      [pk, ctx.outputId, actor.userId],
    );
    if (!r.rows[0]) throw signoffError("AI_SIGNOFF_NOT_PENDING");
    // AM-PPB005: the signed-off classification's AI-draft alerts become normal alerts (same transaction)
    const promoted = await resolveDraftAlerts(client, pk, "SIGNED_OFF", actor.userId, ctx.basis);
    return { ...r.rows[0], promotedAlertIds: promoted };
  },
};

// ── report_instance (DRAFTED_DOCUMENT when ai_assisted; S-13, S-14) ─────────────────────────────────────────────────

/** §5.1 DRAFTED_DOCUMENT payload of a report_instance row (contentHash = sha256 of the stored content_jsonb). */
export async function reportPayload(client: Pick<PoolClient, "query">, reportId: string) {
  const r = await client.query(`SELECT title, template_id, unit_id, case_id FROM report_instance WHERE report_id = $1::uuid`, [reportId]);
  const row = r.rows[0];
  if (!row) return null;
  const contentHash = await dbContentHash(client, "report_instance", "content_jsonb", "report_id", reportId);
  return {
    row,
    payload: { contentHash, title: row.title, ...(row.template_id ? { templateId: row.template_id } : {}) },
  };
}

/** Node of a report: its unit, else its case's unit (gate_report_instance_fn), else 'ap'. */
export async function reportNode(client: Pick<PoolClient, "query">, reportId: string): Promise<string> {
  const r = await client.query(
    `SELECT COALESCE(ri.unit_id, cr.unit_id) AS unit_id FROM report_instance ri LEFT JOIN case_record cr ON cr.case_id = ri.case_id
      WHERE ri.report_id = $1::uuid`,
    [reportId],
  );
  return nodePathForUnit(client, r.rows[0]?.unit_id ?? null);
}

const reportInstanceHandler: LegacyStateHandler = {
  table: "report_instance",
  modifyAllowed: false,
  async contentHashCheck(client, pk, payload) {
    const h = await dbContentHash(client, "report_instance", "content_jsonb", "report_id", pk);
    return h !== null && (payload as { contentHash?: unknown }).contentHash === h;
  },
  async lazyRaise(client, pk) {
    const r = await client.query(`SELECT ai_assisted, state_id, approved_by, exported_at, created_by FROM report_instance WHERE report_id = $1::uuid FOR UPDATE`, [pk]);
    const row = r.rows[0];
    if (!row) throw signoffError("NOT_FOUND");
    if (row.ai_assisted !== true) throw signoffError("NOT_FOUND", "The report is not AI-assisted");
    const approved = ["APPROVED", "EXPORTED"].includes(row.state_id) || row.approved_by !== null || row.exported_at !== null;
    const p = await reportPayload(client, pk);
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "DRAFTED_DOCUMENT",
      subjectRef: `report_instance:${pk}`,
      nodePath: await reportNode(client, pk),
      payload: p!.payload,
      modelRef: MODEL_REF,
      // security repair P12-R1: the expired draft's requester (else the report's author) stays the requester
      requestedBy: await lazyRaiseRequester(client, APP, `report_instance:${pk}`, row.created_by),
    });
    if (!approved) await client.query(`UPDATE report_instance SET ai_output_id = $1::uuid WHERE report_id = $2::uuid`, [outputId, pk]);
    return outputId;
  },
  async apply(client, pk, outcome, ctx) {
    const actor = await localActor(client, ctx.signer.userId);
    const remarks = typeof ctx.extra?.remarks === "string" ? ctx.extra.remarks : undefined;
    if (outcome === "REJECTED") {
      const newState = await transitionOrThrow(client, pk, "sm_report", "REJECT", actor, remarks);
      return { report_id: pk, state_id: newState };
    }
    // one statement: the gated approval stamp that also (re)binds the link (§4.3)
    await client.query(`UPDATE report_instance SET ai_output_id = $2::uuid, approved_by = $3::uuid, updated_at = NOW() WHERE report_id = $1::uuid`, [
      pk,
      ctx.outputId,
      actor.userId,
    ]);
    const newState = await transitionOrThrow(client, pk, "sm_report", "APPROVE", actor, remarks);
    return { report_id: pk, state_id: newState, approved_by: actor.userId, ai_output_id: ctx.outputId };
  },
};

// ── sm_alert (ESCALATION; S-1..S-6, CAV-C03a) ───────────────────────────────────────────────────────────────────────

/** Pattern A for an AI-sourced escalation request (§5 S-1/S-2/S-5 row): raise; link only while not escalated. */
export async function raiseAlertEscalation(client: PoolClient, alertId: string, requestedBy: string, reason: string | null): Promise<string> {
  const r = await client.query(
    `SELECT a.alert_id, a.unit_id, a.state_id, a.escalation_level, u.parent_unit_id
       FROM sm_alert a LEFT JOIN organization_unit u ON u.unit_id = a.unit_id WHERE a.alert_id = $1::uuid`,
    [alertId],
  );
  const a = r.rows[0];
  if (!a) throw signoffError("NOT_FOUND");
  const { outputId } = await raiseOutput(client, {
    app: APP,
    outputType: "ESCALATION",
    subjectRef: `sm_alert:${alertId}`,
    nodePath: await alertEscalationNode(client, a.unit_id),
    payload: {
      alertId,
      reason: reason ?? null,
      fromUnitId: a.unit_id ?? null,
      toUnitId: a.parent_unit_id ?? a.unit_id ?? null,
      level: Number(a.escalation_level ?? 0) + 1,
    },
    modelRef: MODEL_REF,
    requestedBy,
  });
  if (!isEscalatedState(a.state_id)) {
    await client.query(`UPDATE sm_alert SET ai_output_id = $1::uuid WHERE alert_id = $2::uuid`, [outputId, alertId]);
  }
  return outputId;
}

const smAlertHandler: LegacyStateHandler = {
  table: "sm_alert",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(`SELECT escalation_source, escalation_reason FROM sm_alert WHERE alert_id = $1::uuid FOR UPDATE`, [pk]);
    const row = r.rows[0];
    if (!row) throw signoffError("NOT_FOUND");
    if (row.escalation_source !== null && row.escalation_source !== "AI") {
      throw new SignoffError("CONFLICT", 409, "The escalation is not AI-sourced; it needs no AI sign-off");
    }
    return raiseAlertEscalation(client, pk, await lazyRaiseRequester(client, APP, `sm_alert:${pk}`), row.escalation_reason ?? null);
  },
  async apply(client, pk, outcome, ctx) {
    const actor = await localActor(client, ctx.signer.userId);
    const transitionId = typeof ctx.extra?.transitionId === "string" ? ctx.extra.transitionId : null;
    const remarks = typeof ctx.extra?.remarks === "string" ? ctx.extra.remarks : undefined;
    if (outcome === "REJECTED") {
      // S-4 reject: the pending request is closed; the link is kept (the rejected output stays recorded)
      const r = await client.query(
        `UPDATE sm_alert SET pending_approval = FALSE, approved_by = $2::uuid, approved_at = NOW(),
                escalation_reason = COALESCE(escalation_reason, '') || ' [REJECTED]', updated_at = NOW()
          WHERE alert_id = $1::uuid AND pending_approval = TRUE
          RETURNING alert_id, state_id, pending_approval, ai_output_id`,
        [pk, actor.userId],
      );
      if (!r.rows[0] && ctx.extra?.requirePending === true) throw signoffError("AI_SIGNOFF_NOT_PENDING");
      const s = await client.query(`SELECT alert_id, state_id, pending_approval, ai_output_id FROM sm_alert WHERE alert_id = $1::uuid`, [pk]);
      return s.rows[0] ?? {};
    }
    if (transitionId) {
      // S-5/S-6 gated workflow escalation: bind the signed output while the alert is not yet escalated, close the
      // request, then the transition (the state entry is the gated event) — one transaction.
      await client.query(
        `UPDATE sm_alert SET ai_output_id = $2::uuid, pending_approval = FALSE, approved_by = $3::uuid, approved_at = NOW(), updated_at = NOW()
          WHERE alert_id = $1::uuid`,
        [pk, ctx.outputId, actor.userId],
      );
      const newState = await transitionOrThrow(client, pk, "sm_alert", transitionId, actor, remarks);
      return { alert_id: pk, state_id: newState, ai_output_id: ctx.outputId };
    }
    // S-3 approve: unit moves to the parent, level + 1, ESCALATED — and the link (re)binds in the same statement
    const r = await client.query(
      `UPDATE sm_alert a SET pending_approval = FALSE, approved_by = $2::uuid, approved_at = NOW(),
              escalated_from_unit_id = a.unit_id,
              unit_id = COALESCE((SELECT parent_unit_id FROM organization_unit WHERE unit_id = a.unit_id), a.unit_id),
              escalation_level = COALESCE(a.escalation_level, 0) + 1, state_id = 'ESCALATED',
              ai_output_id = $3::uuid, updated_at = NOW()
        WHERE a.alert_id = $1::uuid AND a.pending_approval = TRUE
        RETURNING alert_id, state_id, unit_id, escalation_level, pending_approval, ai_output_id`,
      [pk, actor.userId, ctx.outputId],
    );
    if (!r.rows[0]) throw signoffError("AI_SIGNOFF_NOT_PENDING");
    return r.rows[0];
  },
};

export const SM_LEGACY_REGISTRY: LegacyStateRegistry = {
  legal_mapping: legalMappingHandler,
  classification_result: classificationHandler,
  report_instance: reportInstanceHandler,
  sm_alert: smAlertHandler,
};
