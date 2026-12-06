import { FastifyInstance, FastifyRequest } from "fastify";
import { query } from "../db";
import { sendError, send404 } from "../errors";
import { createRoleGuard } from "@puda/api-core";
import { legacySignoffBodySchema, runLegacySignoff, sendOutcome, signoffError, type SignoffBody } from "@puda/ai-signoff";
import { requestEscalationApproval, approveEscalation, rejectEscalation, escalationStateOf } from "../services/auto-escalation";
import { legacyDeps, sendGateError } from "../ai-signoff-audit";
import { refuseIfAiDraft } from "../services/ai-draft-alert";

const requireSupervisor = createRoleGuard(["SUPERVISOR", "PLATFORM_ADMINISTRATOR"]);
const idParams = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } } as const;

/**
 * S-3 / S-4 (FR-012-legacy §5, API-LEG-002/003): an AI-sourced escalation (escalation_source NULL or 'AI') is decided
 * only through signOffAndApply (thin wrapper; the registry's sm_alert handler does the UPDATE incl. the unit move);
 * SLA / OFFICER-sourced escalations are not AI outputs and keep the existing UPDATE, with the basis recorded in
 * escalation_reason. Either way the body is {decision, basis} — the old one-click call is a 400 VALIDATION_ERROR.
 */
async function decideEscalation(request: FastifyRequest, id: string, body: SignoffBody) {
  const st = await escalationStateOf(id);
  if (!st || !st.pending) return { statusCode: 404, body: { error: "NOT_FOUND", message: "No pending escalation found", statusCode: 404 } };
  if (st.source === null || st.source === "AI") {
    return runLegacySignoff(legacyDeps(), request, `sm_alert:${id}`, body, { requirePending: true });
  }
  if (body.decision === "MODIFY") throw signoffError("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
  const { userId } = request.authUser!;
  const ok = body.decision === "REJECT" ? await rejectEscalation(id, userId, body.basis) : await approveEscalation(id, userId, body.basis);
  if (!ok) return { statusCode: 404, body: { error: "NOT_FOUND", message: "No pending escalation found", statusCode: 404 } };
  return { statusCode: 200, body: { success: true, escalationSource: st.source, decision: body.decision } };
}

export async function registerEscalationRoutes(app: FastifyInstance): Promise<void> {

  // S-1 (API-LEG-001): an officer requests escalation — escalation_source 'OFFICER', requester recorded, not gated.
  // An open AI escalation cannot be relabelled (409 AI_GATE_ORIGIN_ONE_WAY).
  app.post("/api/v1/alerts/:id/escalate", {
    schema: {
      params: idParams,
      body: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 3, maxLength: 2000 } } },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { reason } = request.body as { reason: string };
      const { userId } = request.authUser!;
      // AM-PPB005: no escalation request on an AI draft alert
      const draftRefusal = await refuseIfAiDraft(reply, id);
      if (draftRefusal) return draftRefusal;

      const ok = await requestEscalationApproval(id, userId, reason);
      if (!ok) {
        const exists = await query(`SELECT 1 FROM sm_alert WHERE alert_id = $1`, [id]);
        if (exists.rows.length === 0) return send404(reply, "ALERT_NOT_FOUND", "Alert not found");
        return sendError(reply, 409, "CONFLICT", "Alert already has pending escalation");
      }
      return { success: true, outputId: null, outputIds: [] };
    } catch (err: unknown) {
      return sendGateError(reply, err, request.log);
    }
  });

  // S-3 (API-LEG-002): approve — a sign-off for AI-sourced escalations
  app.post("/api/v1/alerts/:id/escalation/approve", {
    schema: { params: idParams, body: legacySignoffBodySchema() },
  }, async (request, reply) => {
    if (!requireSupervisor(request, reply)) return;
    try {
      const { id } = request.params as { id: string };
      const draftRefusal = await refuseIfAiDraft(reply, id); // AM-PPB005
      if (draftRefusal) return draftRefusal;
      return sendOutcome(reply, await decideEscalation(request, id, request.body as SignoffBody));
    } catch (err: unknown) {
      return sendGateError(reply, err, request.log);
    }
  });

  // S-4 (API-LEG-003): reject — a REJECT sign-off for AI-sourced escalations (own basis)
  app.post("/api/v1/alerts/:id/escalation/reject", {
    schema: { params: idParams, body: legacySignoffBodySchema({ rejectOnly: true }) },
  }, async (request, reply) => {
    if (!requireSupervisor(request, reply)) return;
    try {
      const { id } = request.params as { id: string };
      const draftRefusal = await refuseIfAiDraft(reply, id); // AM-PPB005
      if (draftRefusal) return draftRefusal;
      return sendOutcome(reply, await decideEscalation(request, id, request.body as SignoffBody));
    } catch (err: unknown) {
      return sendGateError(reply, err, request.log);
    }
  });

  // Get escalation queue (pending approvals)
  app.get("/api/v1/escalation/queue", async (request, reply) => {
    if (!requireSupervisor(request, reply)) return;
    try {
      const result = await query(
        `SELECT a.alert_id, a.alert_ref, a.title, a.priority, a.escalation_reason,
                a.approval_requested_by, a.approval_requested_at, a.escalation_level,
                u.full_name AS requested_by_name
         FROM sm_alert a
         LEFT JOIN user_account u ON u.user_id = a.approval_requested_by
         WHERE a.pending_approval = TRUE
         ORDER BY a.approval_requested_at ASC`,
      );
      return { queue: result.rows };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get escalation queue");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // SLA rules CRUD
  app.get("/api/v1/sla/rules", async (request, reply) => {
    try {
      const result = await query("SELECT * FROM sla_rule WHERE is_active = TRUE ORDER BY sla_minutes ASC");
      return { rules: result.rows };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get SLA rules");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.post("/api/v1/sla/rules", {
    schema: {
      body: {
        type: "object", required: ["priority", "slaMinutes"],
        properties: { priority: { type: "string" }, category: { type: "string" }, entityType: { type: "string" }, slaMinutes: { type: "number" }, escalateToParent: { type: "boolean" } },
      },
    },
  }, async (request, reply) => {
    if (!requireSupervisor(request, reply)) return;
    try {
      const { priority, category, entityType, slaMinutes, escalateToParent } = request.body as {
        priority: string; category?: string; entityType?: string; slaMinutes: number; escalateToParent?: boolean;
      };
      const result = await query(
        `INSERT INTO sla_rule (priority, category, entity_type, sla_minutes, escalate_to_parent)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [priority, category || null, entityType || "sm_alert", slaMinutes, escalateToParent ?? true],
      );
      reply.code(201);
      return { rule: result.rows[0] };
    } catch (err: unknown) {
      request.log.error(err, "Failed to create SLA rule");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // SLA Dashboard
  app.get("/api/v1/dashboard/sla", async (request, reply) => {
    try {
      const stats = await query(
        `SELECT
           COUNT(*) FILTER (WHERE a.created_at + (sr.sla_minutes || ' minutes')::interval > NOW()) AS on_track,
           COUNT(*) FILTER (WHERE a.created_at + (sr.sla_minutes || ' minutes')::interval <= NOW()
                                AND a.created_at + (sr.sla_minutes || ' minutes')::interval > NOW() - INTERVAL '30 minutes') AS at_risk,
           COUNT(*) FILTER (WHERE a.created_at + (sr.sla_minutes || ' minutes')::interval <= NOW() - INTERVAL '30 minutes') AS breached
         FROM sm_alert a
         JOIN sla_rule sr ON sr.priority = a.priority AND sr.entity_type = 'sm_alert' AND sr.is_active = TRUE
         WHERE a.state_id NOT IN ('RESOLVED', 'CLOSED')`,
      );
      return { sla: stats.rows[0] };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get SLA dashboard");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
