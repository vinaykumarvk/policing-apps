/**
 * Forensic legacyStateRegistry (LLD FR-012-legacy §4.3 forensic rows; SU-AI-SIGNOFF LegacyStateHandler).
 * One handler per table carrying a trg_gate trigger in the forensic DB: legal_mapping, ai_finding, report.
 *
 * Every approving apply sets ai_output_id = ctx.outputId in the SAME UPDATE as the approval stamp / state change, so a
 * re-approval swaps the link exactly where the database allows it (R5); trg_gate → ai_gate_enforce then checks the
 * freshly signed output (signed, own subject, unit covered, unconsumed) and consumes it. Workflow transitions run on
 * the sign-off's PoolClient, so the transition commits (or rolls back) with the sign-off.
 */
import type { PoolClient } from "pg";
import {
  dbContentHash,
  lazyRaiseRequester,
  raiseAndLink,
  signoffError,
  type LegacyStateHandler,
  type LegacyStateRegistry,
} from "@puda/ai-signoff";
import { executeTransition } from "./workflow-bridge";

const APP = "forensic" as const;
const MODEL_REF = "forensic:legacy-backfill";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * F-6 closed finding_type → output type mapping (LLD §5 F-6): a finding that links two persons / entities is a
 * SUSPECT_LINK; every other finding type is a RISK_FLAG. (The LLD places this list in packages/ai-signoff config;
 * kept here until that config exists — see the P12 evidence.)
 */
export const SUSPECT_LINK_FINDING_TYPES: readonly string[] = [
  "SUSPECT_LINK",
  "PERSON_LINK",
  "ENTITY_LINK",
  "CONTACT_LINK",
  "COMMUNICATION_LINK",
];
export function findingOutputType(findingType: string | null | undefined): "SUSPECT_LINK" | "RISK_FLAG" {
  return SUSPECT_LINK_FINDING_TYPES.includes(String(findingType ?? "").toUpperCase()) ? "SUSPECT_LINK" : "RISK_FLAG";
}

/** Local account (id + role keys) of the signer's platform username — the workflow guards and stamps use local ids. */
export async function localActor(client: Pick<PoolClient, "query">, username: string): Promise<{ userId: string; roles: string[] }> {
  const r = await client.query(
    `SELECT u.user_id, COALESCE(array_agg(r.role_key) FILTER (WHERE r.role_key IS NOT NULL), '{}') AS roles
       FROM user_account u LEFT JOIN user_role ur ON ur.user_id = u.user_id LEFT JOIN role r ON r.role_id = ur.role_id
      WHERE u.username = $1 AND u.is_active IS NOT FALSE GROUP BY u.user_id LIMIT 1`,
    [username],
  );
  if (!r.rows[0]) throw signoffError("FORBIDDEN", "No local account for the signer");
  return { userId: r.rows[0].user_id, roles: r.rows[0].roles as string[] };
}

/** Workflow result → taxonomy error (thrown inside the sign-off transaction, so everything rolls back). */
function transitionFailure(error: string | undefined): Error {
  switch (error) {
    case "TRANSITION_NOT_FOUND":
      return signoffError("TRANSITION_NOT_FOUND", "Transition not found");
    case "INVALID_STATE":
      return signoffError("INVALID_STATE", "Transition is not allowed from the current state");
    case "ENTITY_NOT_FOUND":
      return signoffError("NOT_FOUND", "Not found");
    case "GUARD_FAILED":
    case "UNAUTHORIZED_ROLE":
    case "UNAUTHORIZED_ACTOR_TYPE":
    case "FORBIDDEN":
      return signoffError("FORBIDDEN", "Your role may not perform this transition");
    default:
      return signoffError("CONFLICT", "Transition failed");
  }
}

async function transition(
  client: PoolClient,
  entityId: string,
  entityType: string,
  transitionId: unknown,
  signerUsername: string,
  remarks?: string,
): Promise<string | undefined> {
  if (typeof transitionId !== "string" || transitionId.length === 0) throw signoffError("VALIDATION_ERROR", "transitionId is required");
  const actor = await localActor(client, signerUsername);
  const res = await executeTransition(entityId, entityType, transitionId, actor.userId, "OFFICER", actor.roles, remarks, undefined, client);
  if (!res.success) throw transitionFailure(res.error);
  return res.newStateId;
}

const unitPathSql = (unitExpr: string) => `COALESCE(ai_gate_unit_path(${unitExpr})::text, 'ap')`;

// ── legal_mapping (LEGAL_SECTION_SUGGESTION; F-1 /confirm, F-2 /approve, F-3 /reject) ──
export async function raiseLegalMappingOutput(
  client: PoolClient,
  mappingId: string,
  requestedBy: string,
  opts: { refuseDecided?: boolean } = {},
): Promise<string> {
  const r = await client.query(
    `SELECT lm.mapping_id, lm.state_id, lm.entity_type, lm.entity_id, lm.statute_id, lm.mapping_source, lm.confidence, lm.rationale,
            (lm.confirmed IS TRUE OR lm.state_id = 'CONFIRMED' OR lm.approved_by IS NOT NULL) AS approved,
            sl.act_name, sl.section, ${unitPathSql("ai_gate_entity_unit(lm.entity_type, lm.entity_id)")} AS node_path
       FROM legal_mapping lm LEFT JOIN statute_library sl ON sl.statute_id = lm.statute_id
      WHERE lm.mapping_id = $1::uuid FOR UPDATE OF lm`,
    [mappingId],
  );
  const m = r.rows[0];
  if (!m) throw signoffError("NOT_FOUND", "Mapping not found");
  if (m.mapping_source === "MANUAL") throw signoffError("CONFLICT", "An officer-authored mapping needs no AI sign-off");
  // a decided row (confirmed / rejected) has nothing left to sign: a second approve of the same row is NOT_PENDING
  if (opts.refuseDecided && (m.approved || m.state_id === "REJECTED")) throw signoffError("AI_SIGNOFF_NOT_PENDING");
  return raiseAndLink(client, {
    app: APP,
    outputType: "LEGAL_SECTION_SUGGESTION",
    table: "legal_mapping",
    pkColumn: "mapping_id",
    pk: mappingId,
    nodePath: m.node_path,
    payload: {
      statuteId: m.statute_id,
      actName: m.act_name ?? null,
      section: m.section ?? null,
      confidence: m.confidence === null ? null : Number(m.confidence),
      ...(m.rationale ? { rationale: m.rationale } : {}),
      entityType: m.entity_type,
      entityId: m.entity_id,
    },
    explanation: { source: m.mapping_source },
    modelRef: `forensic:legal-mapper:${String(m.mapping_source).toLowerCase()}`,
    requestedBy,
    link: !m.approved,
  });
}

const legalMappingHandler: LegacyStateHandler = {
  table: "legal_mapping",
  modifyAllowed: true,
  lazyRaise: async (client, pk) =>
    raiseLegalMappingOutput(client, pk, await lazyRaiseRequester(client, APP, `legal_mapping:${pk}`), { refuseDecided: true }),
  async apply(client, pk, outcome, ctx) {
    const actor = await localActor(client, ctx.signer.userId);
    if (outcome === "REJECTED") {
      const r = await client.query(
        `UPDATE legal_mapping SET state_id = 'REJECTED', rejected_by = $2, rejected_at = now(), rejection_reason = $3
          WHERE mapping_id = $1::uuid AND state_id IN ('SUGGESTED','PENDING_APPROVAL') AND confirmed IS NOT TRUE
          RETURNING mapping_id, state_id, confirmed, statute_id, ai_output_id`,
        [pk, actor.userId, ctx.basis],
      );
      if (!r.rows[0]) throw signoffError("CONFLICT", "Mapping is not in a rejectable state");
      return r.rows[0];
    }
    let statuteId: string | null = null;
    if (outcome === "SIGNED_MODIFIED") {
      const sid = (ctx.modifiedPayload as { statuteId?: unknown } | undefined)?.statuteId;
      if (typeof sid !== "string" || !UUID_RE.test(sid)) throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId must be a statute id");
      const s = await client.query(`SELECT 1 FROM statute_library WHERE statute_id = $1::uuid AND is_active IS NOT FALSE`, [sid]);
      if (!s.rows[0]) throw signoffError("VALIDATION_ERROR", "modifiedPayload.statuteId is not an active statute");
      statuteId = sid;
    }
    const r = await client.query(
      `UPDATE legal_mapping
          SET ai_output_id = $2::uuid, state_id = 'CONFIRMED', confirmed = TRUE, confirmed_by = $3, confirmed_at = now(),
              approved_by = $3, approved_at = now(), rationale = $4, statute_id = COALESCE($5::uuid, statute_id)
        WHERE mapping_id = $1::uuid AND state_id IN ('SUGGESTED','PENDING_APPROVAL') AND confirmed IS NOT TRUE
        RETURNING mapping_id, state_id, confirmed, statute_id, ai_output_id`,
      [pk, ctx.outputId, actor.userId, ctx.basis, statuteId],
    );
    if (!r.rows[0]) throw signoffError("CONFLICT", "Mapping is not in an approvable state");
    return r.rows[0];
  },
};

// ── ai_finding (SUSPECT_LINK / RISK_FLAG; F-6) ──
export const FINDING_APPROVE_TRANSITIONS = /^(CONFIRM|ESCALATE)_[A-Z_]+$/;
export const FINDING_REJECT_TRANSITIONS = /^REJECT_FP_[A-Z_]+$/;

const findingHandler: LegacyStateHandler = {
  table: "ai_finding",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(
      `SELECT f.finding_id, f.finding_type, f.title, f.evidence_refs, f.confidence, f.severity, f.state_id,
              ${unitPathSql("ai_gate_case_unit(f.case_id)")} AS node_path
         FROM ai_finding f WHERE f.finding_id = $1::uuid FOR UPDATE OF f`,
      [pk],
    );
    const f = r.rows[0];
    if (!f) throw signoffError("NOT_FOUND", "Finding not found");
    if (f.state_id === "FALSE_POSITIVE") throw signoffError("AI_SIGNOFF_NOT_PENDING");
    const outputType = findingOutputType(f.finding_type);
    const payload =
      outputType === "SUSPECT_LINK"
        ? { findingId: f.finding_id, findingType: f.finding_type, title: f.title, evidenceRefs: f.evidence_refs ?? [], confidence: f.confidence === null ? null : Number(f.confidence) }
        : { entityType: "ai_finding", entityId: f.finding_id, category: f.finding_type, riskScore: f.confidence === null ? null : Number(f.confidence), factors: { severity: f.severity, title: f.title } };
    return raiseAndLink(client, {
      app: APP,
      outputType,
      table: "ai_finding",
      pkColumn: "finding_id",
      pk,
      nodePath: f.node_path,
      payload,
      modelRef: MODEL_REF,
      requestedBy: await lazyRaiseRequester(client, APP, `ai_finding:${pk}`),
      link: !["CONFIRMED", "ESCALATED"].includes(f.state_id),
    });
  },
  async apply(client, pk, outcome, ctx) {
    const transitionId = ctx.extra?.transitionId;
    const remarks = typeof ctx.extra?.remarks === "string" ? (ctx.extra.remarks as string) : undefined;
    if (outcome === "REJECTED") {
      if (typeof transitionId !== "string" || !FINDING_REJECT_TRANSITIONS.test(transitionId)) {
        throw signoffError("VALIDATION_ERROR", "A REJECT decision needs a REJECT_FP_* transition");
      }
      const state = await transition(client, pk, "forensic_finding", transitionId, ctx.signer.userId, remarks);
      return { finding_id: pk, state_id: state };
    }
    if (typeof transitionId !== "string" || !FINDING_APPROVE_TRANSITIONS.test(transitionId)) {
      throw signoffError("VALIDATION_ERROR", "A CONCUR decision needs a CONFIRM_* or ESCALATE_* transition");
    }
    // link the signed output while the finding is not yet adverse (an already CONFIRMED finding keeps its frozen link)
    await client.query(
      `UPDATE ai_finding SET ai_output_id = $2::uuid
        WHERE finding_id = $1::uuid AND state_id NOT IN ('CONFIRMED','ESCALATED') AND ai_output_id IS DISTINCT FROM $2::uuid`,
      [pk, ctx.outputId],
    );
    const state = await transition(client, pk, "forensic_finding", transitionId, ctx.signer.userId, remarks);
    return { finding_id: pk, state_id: state };
  },
};

// ── report (DRAFTED_DOCUMENT when ai_assisted; F-7) ──
/** Raise the report's DRAFTED_DOCUMENT; linked only while the row is not approved (re-approval: raise-only, §4.1). */
export async function raiseReportOutput(client: PoolClient, reportId: string, requestedBy: string, sources: unknown[] = []): Promise<string> {
  const r = await client.query(
    `SELECT r.report_id, r.title, r.template_id, r.ai_assisted,
            (r.state_id IN ('APPROVED','PUBLISHED') OR r.approved_by IS NOT NULL OR r.approved_at IS NOT NULL OR r.published_at IS NOT NULL) AS approved,
            encode(sha256(convert_to(COALESCE(r.content_jsonb, '{}'::jsonb)::text, 'UTF8')), 'hex') AS content_hash,
            ${unitPathSql("ai_gate_case_unit(r.case_id)")} AS node_path
       FROM report r WHERE r.report_id = $1::uuid FOR UPDATE OF r`,
    [reportId],
  );
  const rep = r.rows[0];
  if (!rep) throw signoffError("NOT_FOUND", "Report not found");
  return raiseAndLink(client, {
    app: APP,
    outputType: "DRAFTED_DOCUMENT",
    table: "report",
    pkColumn: "report_id",
    pk: reportId,
    nodePath: rep.node_path,
    payload: { contentHash: rep.content_hash, title: rep.title, ...(rep.template_id ? { templateId: rep.template_id } : {}) },
    sources,
    modelRef: MODEL_REF,
    requestedBy,
    link: !rep.approved,
  });
}

const reportHandler: LegacyStateHandler = {
  table: "report",
  modifyAllowed: false,
  async lazyRaise(client, pk) {
    const r = await client.query(`SELECT ai_assisted, state_id, created_by FROM report WHERE report_id = $1::uuid`, [pk]);
    if (!r.rows[0]) throw signoffError("NOT_FOUND", "Report not found");
    if (["APPROVED", "PUBLISHED", "REJECTED", "SUPERSEDED"].includes(r.rows[0].state_id)) throw signoffError("AI_SIGNOFF_NOT_PENDING");
    if (r.rows[0].ai_assisted !== true) throw signoffError("CONFLICT", "The report is not AI-assisted; no sign-off is needed");
    // security repair P12-R1: the expired draft's requester (else the report's author) stays the requester, so the
    // officer who generated the draft cannot sign its lazily re-raised replacement after expiry (keeps S-04's intent)
    return raiseReportOutput(client, pk, await lazyRaiseRequester(client, APP, `report:${pk}`, r.rows[0].created_by));
  },
  async contentHashCheck(client, pk, payload) {
    const want = (payload as { contentHash?: unknown }).contentHash;
    const have = await dbContentHash(client, "report", "content_jsonb", "report_id", pk);
    return typeof want === "string" && have !== null && want === have;
  },
  async apply(client, pk, outcome, ctx) {
    const remarks = typeof ctx.extra?.remarks === "string" ? (ctx.extra.remarks as string) : undefined;
    if (outcome === "REJECTED") {
      const state = await transition(client, pk, "forensic_report", "REJECT", ctx.signer.userId, remarks);
      return { report_id: pk, state_id: state };
    }
    const actor = await localActor(client, ctx.signer.userId);
    // ONE statement: the gated approval event that also swaps the link on a re-approval (Gate C att. 3 F-002)
    const upd = await client.query(
      `UPDATE report SET ai_output_id = $2::uuid, approved_at = now(), approved_by = $3 WHERE report_id = $1::uuid RETURNING report_id`,
      [pk, ctx.outputId, actor.userId],
    );
    if (!upd.rows[0]) throw signoffError("NOT_FOUND", "Report not found");
    const state = await transition(client, pk, "forensic_report", "APPROVE", ctx.signer.userId, remarks);
    return { report_id: pk, state_id: state, ai_output_id: ctx.outputId };
  },
};

export const FORENSIC_LEGACY_REGISTRY: LegacyStateRegistry = {
  legal_mapping: legalMappingHandler,
  ai_finding: findingHandler,
  report: reportHandler,
};
