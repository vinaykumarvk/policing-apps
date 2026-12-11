/**
 * PPB-005 / AM-PPB005 (operator decision 2026-12-06 "Draft alert, needs sign-off").
 *
 * An alert auto-created from an AI classification that is not REVIEWED is an AI DRAFT (migration
 * 072_ai_draft_alert.sql). Nobody can act on it — assign, acknowledge, escalate, transition, convert to a case, share,
 * export, raise a platform request, dismiss or mark false positive — until an officer signs off the classification
 * through the existing sign-off path (signOffAndApply, registry handler `classification_result`): the legacy wrapper
 * POST /api/v1/alerts/:id/ai-draft/signoff (API-LEG-012), or the generic API-SIGN-003 (linked outputId) / API-SIGN-006
 * (subjectRef `classification_result:<id>`), which the federated KAVACH queue also uses. CONCUR makes the alert a normal alert;
 * REJECT dismisses it with the officer's basis as the reason. Every refusal is 409 AI_GATE_SIGNOFF_REQUIRED (the
 * existing taxonomy code; the database trigger raises the same code behind the API).
 */
import type { FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import { raiseOutput } from "@puda/ai-signoff";
import { pool, query } from "../db";
import { logError } from "@puda/api-core";
import { insertAuditRow } from "../events/audit-events";

const APP = "social-media" as const;
const MODEL_REF = "legacy:social-media";

export const AI_DRAFT_REFUSAL_CODE = "AI_GATE_SIGNOFF_REQUIRED";

export interface AiDraftState {
  isDraft: boolean;
  classificationId: string | null;
  resolution: string | null;
}

/** Draft state of one alert, or null when the alert does not exist. */
export async function aiDraftStateOf(alertId: string, db: Pick<PoolClient, "query"> = { query } as Pick<PoolClient, "query">): Promise<AiDraftState | null> {
  const r = await db.query(
    `SELECT is_ai_draft, source_classification_id, ai_draft_resolution FROM sm_alert WHERE alert_id = $1::uuid`,
    [alertId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return { isDraft: row.is_ai_draft === true, classificationId: row.source_classification_id ?? null, resolution: row.ai_draft_resolution ?? null };
}

/** The 409 body for an action on an AI draft (AM-PPB005; api.openapi AiDraftRefusal). */
export function aiDraftRefusalBody(alertId: string, st: AiDraftState) {
  const subjectRef = st.classificationId ? `classification_result:${st.classificationId}` : null;
  const rejected = st.resolution === "REJECTED";
  return {
    error: AI_DRAFT_REFUSAL_CODE,
    message: rejected
      ? "This AI-suggested alert was dismissed when its classification was rejected"
      : "This alert is an AI suggestion pending review: sign off its classification before acting on it",
    statusCode: 409,
    aiDraft: {
      alertId,
      classificationId: st.classificationId,
      resolution: st.resolution,
      subjectRef,
      signoffPath: st.resolution === null && subjectRef ? `/api/v1/alerts/${alertId}/ai-draft/signoff` : null,
    },
  };
}

/**
 * Refuse an action on an AI draft. Returns the sent reply when the alert is a draft (caller returns it), null when the
 * action may proceed (not a draft, or the alert does not exist — the route's own 404 handles that).
 */
export async function refuseIfAiDraft(reply: FastifyReply, alertId: string | null | undefined): Promise<FastifyReply | null> {
  if (!alertId) return null;
  const st = await aiDraftStateOf(alertId);
  if (!st || !st.isDraft) return null;
  return reply.code(409).send(aiDraftRefusalBody(alertId, st));
}

export interface DraftAlertInput {
  classificationId: string;
  contentId: string;
  priority: string;
  title: string;
  description: string;
  /** system:social-media:<service> — requester of the RISK_FLAG output raised for the classification */
  service: "ingestion" | "classify";
}

/**
 * Create the alert of a classification (S-12) in one transaction: the INSERT carries the classification link, so the
 * database marks it a draft unless the classification is REVIEWED. For a draft, the classification's RISK_FLAG output is
 * raised and linked (pattern A, §4.1) so it shows in the sign-off queues; a raise failure is logged and does not lose
 * the alert (savepoint) — the sign-off then raises lazily (signOffAndApply step 3).
 */
export async function createAlertFromClassification(input: DraftAlertInput): Promise<{ alertId: string; isAiDraft: boolean; outputId: string | null }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO sm_alert
         (alert_type, priority, title, description, content_id, state_id, alert_ref, source_classification_id)
       VALUES
         ('AUTO_DETECTED', $1, $2, $3, $4, 'NEW',
          'SM-ALERT-' || to_char(now(), 'YYYY') || '-' || lpad(nextval('sm_alert_ref_seq')::text, 6, '0'), $5::uuid)
       RETURNING alert_id, is_ai_draft`,
      [input.priority, input.title, input.description, input.contentId, input.classificationId],
    );
    const alertId = ins.rows[0].alert_id as string;
    const isAiDraft = ins.rows[0].is_ai_draft === true;
    let outputId: string | null = null;
    if (isAiDraft) {
      await client.query("SAVEPOINT ai_draft_raise");
      try {
        outputId = await raiseClassificationOutput(client, input.classificationId, `system:social-media:${input.service}`);
        await client.query("RELEASE SAVEPOINT ai_draft_raise");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT ai_draft_raise");
        logError("AI draft: RISK_FLAG raise failed (sign-off will raise lazily)", { alertId, error: String((err as Error)?.message ?? err).split(":")[0] });
      }
    }
    await client.query("COMMIT");
    return { alertId, isAiDraft, outputId };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Raise + link the RISK_FLAG output of an unlinked, unsigned classification (pattern A). Returns the existing pending
 * output when the classification is already linked to one, null when there is nothing to raise.
 */
async function raiseClassificationOutput(client: PoolClient, classificationId: string, requestedBy: string): Promise<string | null> {
  const r = await client.query(
    `SELECT c.classification_id, c.entity_type, c.entity_id, c.category, c.risk_score, c.risk_factors, c.review_status,
            c.ai_output_id, o.status AS output_status
       FROM classification_result c LEFT JOIN ai_output o ON o.output_id = c.ai_output_id
      WHERE c.classification_id = $1::uuid FOR UPDATE OF c`,
    [classificationId],
  );
  const c = r.rows[0];
  if (!c || c.review_status === "REVIEWED") return null;
  if (c.ai_output_id && c.output_status === "PENDING_REVIEW") return c.ai_output_id as string;
  const node = await client.query(`SELECT COALESCE(ai_gate_unit_path(ai_gate_entity_unit($1, $2::uuid))::text, 'ap') AS p`, [c.entity_type, c.entity_id]);
  const { outputId } = await raiseOutput(client, {
    app: APP,
    outputType: "RISK_FLAG",
    subjectRef: `classification_result:${classificationId}`,
    nodePath: node.rows[0]?.p || "ap",
    payload: {
      entityType: c.entity_type,
      entityId: c.entity_id,
      category: c.category ?? null,
      riskScore: c.risk_score !== null && c.risk_score !== undefined ? Number(c.risk_score) : null,
      factors: c.risk_factors ?? [],
    },
    modelRef: MODEL_REF,
    requestedBy,
  });
  await client.query(`UPDATE classification_result SET ai_output_id = $1::uuid WHERE classification_id = $2::uuid`, [outputId, classificationId]);
  return outputId;
}

/**
 * Inside the classification sign-off transaction (registry handler `classification_result`): CONCUR/MODIFY promotes the
 * classification's open draft alerts to normal alerts; REJECT dismisses them with the basis as the reason. One audit_log
 * row per alert. Returns the alert ids touched.
 */
export async function resolveDraftAlerts(
  client: Pick<PoolClient, "query">,
  classificationId: string,
  outcome: "SIGNED_OFF" | "REJECTED",
  actorUserId: string,
  basis: string,
): Promise<string[]> {
  const r =
    outcome === "SIGNED_OFF"
      ? await client.query(
          `UPDATE sm_alert SET is_ai_draft = false, ai_draft_resolution = 'SIGNED_OFF', ai_draft_resolved_at = NOW(),
                  ai_draft_resolved_by = $2::uuid, updated_at = NOW(), row_version = row_version + 1
            WHERE source_classification_id = $1::uuid AND is_ai_draft AND ai_draft_resolution IS NULL
            RETURNING alert_id, state_id`,
          [classificationId, actorUserId],
        )
      : await client.query(
          `UPDATE sm_alert SET state_id = 'DISMISSED', ai_draft_resolution = 'REJECTED', ai_draft_resolved_at = NOW(),
                  ai_draft_resolved_by = $2::uuid, ai_draft_resolution_reason = $3, updated_at = NOW(), row_version = row_version + 1
            WHERE source_classification_id = $1::uuid AND is_ai_draft AND ai_draft_resolution IS NULL
            RETURNING alert_id, state_id`,
          [classificationId, actorUserId, basis],
        );
  for (const a of r.rows) {
    const eventType = outcome === "SIGNED_OFF" ? "AI_DRAFT_SIGNED_OFF" : "AI_DRAFT_REJECTED";
    // ADR-006 D-P4-4: the row and its audit.event.v1 commit with the sign-off transaction
    await insertAuditRow(
      client,
      `INSERT INTO audit_log (entity_type, entity_id, event_type, from_state, to_state, actor_type, actor_id, remarks)
       VALUES ('sm_alert', $1, $2, 'AI_DRAFT', $3, 'OFFICER', $4, $5) RETURNING audit_id`,
      [a.alert_id, eventType, a.state_id, actorUserId, `classification_result:${classificationId}`],
      { entityType: "sm_alert", entityId: a.alert_id, eventType, actorSub: actorUserId },
    );
  }
  return r.rows.map((a: { alert_id: string }) => a.alert_id);
}
