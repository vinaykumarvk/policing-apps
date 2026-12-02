/**
 * Alert rules — FR-13 AC-FR-13-01 (LLD FR-001 FX-20).
 * Contracts: API-FR001-001 / AUTH-FR001-001 (list, any authenticated user),
 *            API-FR001-004 / AUTH-FR001-004 (create, SUPERVISOR / ADMINISTRATOR / PLATFORM_ADMINISTRATOR).
 * Both routes sit behind the app's global auth hook; the create is recorded by the global audit logger.
 */
import { FastifyInstance } from "fastify";
import { createRoleGuard } from "@puda/api-core";
import { query } from "../db";
import { sendError } from "../errors";

const requireAlertRuleWrite = createRoleGuard(["SUPERVISOR", "ADMINISTRATOR", "PLATFORM_ADMINISTRATOR"]);

const RULE_COLUMNS = `rule_id, rule_name, entity_type, event_type, conditions, alert_type, severity, sla_hours,
  auto_assign_role, is_active, created_by, created_at, updated_at`;

export async function registerAlertRuleRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/alert-rules", {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
          active: { type: "boolean" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { limit = 50, offset = 0, active } = request.query as { limit?: number; offset?: number; active?: boolean };
      const result = await query(
        `SELECT ${RULE_COLUMNS}, COUNT(*) OVER() AS total_count
         FROM alert_rule
         WHERE ($1::boolean IS NULL OR is_active = $1)
         ORDER BY created_at DESC, rule_id DESC
         LIMIT $2 OFFSET $3`,
        [active ?? null, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(String(result.rows[0].total_count), 10) : 0;
      return { rules: result.rows.map(({ total_count: _, ...r }) => r), total };
    } catch (err: unknown) {
      request.log.error(err, "Failed to list alert rules");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.post("/api/v1/alert-rules", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["ruleName", "entityType", "eventType"],
        properties: {
          ruleName: { type: "string", minLength: 1, maxLength: 200 },
          entityType: { type: "string", minLength: 1, maxLength: 100 },
          eventType: { type: "string", minLength: 1, maxLength: 100 },
          conditions: { type: "object" },
          alertType: { type: "string", minLength: 1, maxLength: 100 },
          severity: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"] },
          slaHours: { type: "integer", minimum: 1, maximum: 720 },
          autoAssignRole: { type: "string", maxLength: 100 },
        },
      },
    },
  }, async (request, reply) => {
    if (!requireAlertRuleWrite(request, reply)) return;
    try {
      const b = request.body as {
        ruleName: string; entityType: string; eventType: string; conditions?: Record<string, unknown>;
        alertType?: string; severity?: string; slaHours?: number; autoAssignRole?: string;
      };
      const result = await query(
        `INSERT INTO alert_rule (rule_name, entity_type, event_type, conditions, alert_type, severity, sla_hours, auto_assign_role, created_by)
         VALUES ($1, $2, $3, $4, COALESCE($5, 'RULE_TRIGGERED'), COALESCE($6, 'MEDIUM'), COALESCE($7, 24), $8, $9)
         RETURNING ${RULE_COLUMNS}`,
        [
          b.ruleName, b.entityType, b.eventType, JSON.stringify(b.conditions ?? {}),
          b.alertType ?? null, b.severity ?? null, b.slaHours ?? null, b.autoAssignRole ?? null,
          request.authUser!.userId,
        ],
      );
      reply.code(201);
      return { rule: result.rows[0] };
    } catch (err: unknown) {
      request.log.error(err, "Failed to create alert rule");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
