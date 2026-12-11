import { FastifyInstance } from "fastify";
import { query } from "../db";
import { executeTransition } from "../workflow-bridge";
import { getAvailableTransitions } from "../workflow-bridge/transitions";
import { createRoleGuard, send404, sendError } from "@puda/api-core";
import { dataScope, scopeSlot } from "../scope-filter";

export async function registerCaseRoutes(app: FastifyInstance): Promise<void> {
  const requireCaseAction = createRoleGuard(["INTELLIGENCE_ANALYST", "SUPERVISORY_OFFICER", "ADMINISTRATOR"]);
  app.get("/api/v1/cases", {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          state_id: { type: "string", maxLength: 100 },
          priority: { type: "string", maxLength: 50 },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    const scope = dataScope(request);
    try {
      const { state_id, priority, limit: rawLimit, offset: rawOffset } = request.query as Record<string, string | undefined>;
      const unitId = request.authUser?.unitId || null;
      const s = scopeSlot(scope, "dopams_case.unit_id", 3, "($3::uuid IS NULL OR unit_id = $3::uuid)", unitId);
      const limit = Math.min(Math.max(parseInt(rawLimit || "50", 10) || 50, 1), 200);
      const offset = Math.max(parseInt(rawOffset || "0", 10) || 0, 0);

      const result = await query(
        `SELECT case_id, case_number, title, case_type, priority, state_id,
                assigned_to, created_by, created_at,
                COUNT(*) OVER() AS total_count
         FROM dopams_case
         WHERE ($1::text IS NULL OR state_id = $1)
           AND ($2::text IS NULL OR priority = $2)
           AND ${s.sql}
         ORDER BY created_at DESC
         LIMIT $4 OFFSET $5`,
        [state_id || null, priority || null, s.value, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
      return { cases: result.rows.map(({ total_count, ...r }) => r), total };
    } catch (err) {
      request.log.error(err, "Failed to list cases");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to list cases" });
    }
  });

  app.get("/api/v1/cases/facets", async (request, reply) => {
    const scope = dataScope(request);
    try {
      const unitId = request.authUser?.unitId || null;
      const s = scopeSlot(scope, "dopams_case.unit_id", 1, "($1::uuid IS NULL OR unit_id = $1::uuid)", unitId);
      const [stateRows, priorityRows] = await Promise.all([
        query(`SELECT state_id AS value, COUNT(*)::int AS count FROM dopams_case WHERE ${s.sql} GROUP BY state_id ORDER BY count DESC`, [s.value]),
        query(`SELECT priority AS value, COUNT(*)::int AS count FROM dopams_case WHERE ${s.sql} GROUP BY priority ORDER BY count DESC`, [s.value]),
      ]);
      return { facets: { state_id: stateRows.rows, priority: priorityRows.rows } };
    } catch (err) {
      request.log.error(err, "Failed to fetch case facets");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to fetch case facets" });
    }
  });

  app.get("/api/v1/cases/:id", {
    schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const scope = dataScope(request);
    try {
      const { id } = request.params as { id: string };
      const unitId = request.authUser?.unitId || null;
      const s = scopeSlot(scope, "dopams_case.unit_id", 2, "($2::uuid IS NULL OR unit_id = $2::uuid)", unitId);
      const result = await query(
        `SELECT case_id, case_number, title, description, case_type, priority, state_id, row_version,
                assigned_to, created_by, created_at, updated_at
         FROM dopams_case WHERE case_id = $1 AND ${s.sql}`,
        [id, s.value],
      );
      if (result.rows.length === 0) {
        return send404(reply, "CASE_NOT_FOUND", "Case not found");
      }
      return { case: result.rows[0] };
    } catch (err) {
      request.log.error(err, "Failed to fetch case");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to fetch case" });
    }
  });

  // ADR-006 D-P4-3: forensic findings linked to this case (consumed from forensic.finding.v1), read-only. Same case
  // scope as GET /api/v1/cases/:id: a case outside the caller's scope is CASE_NOT_FOUND. A link whose case reference
  // could not be resolved when it arrived matches the case by case_number.
  app.get("/api/v1/cases/:id/forensic-findings", {
    schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const scope = dataScope(request);
    try {
      const { id } = request.params as { id: string };
      const unitId = request.authUser?.unitId || null;
      const s = scopeSlot(scope, "dopams_case.unit_id", 2, "($2::uuid IS NULL OR unit_id = $2::uuid)", unitId);
      const c = await query(`SELECT case_id, case_number FROM dopams_case WHERE case_id = $1 AND ${s.sql}`, [id, s.value]);
      if (c.rows.length === 0) {
        return send404(reply, "CASE_NOT_FOUND", "Case not found");
      }
      const result = await query(
        `SELECT finding_id, forensic_case_id, case_number, dopams_case_ref, finding_type, severity, confidence, state,
                row_version, event_id, received_at
           FROM forensic_finding_link
          WHERE dopams_case_id = $1 OR (dopams_case_id IS NULL AND $2::text IS NOT NULL AND dopams_case_ref = $2::text)
          ORDER BY received_at DESC, finding_id`,
        [id, c.rows[0].case_number ?? null],
      );
      return {
        findings: result.rows.map((r) => ({ ...r, confidence: r.confidence === null ? null : Number(r.confidence) })),
        total: result.rows.length,
      };
    } catch (err) {
      request.log.error(err, "Failed to list forensic findings");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to list forensic findings" });
    }
  });

  app.post("/api/v1/cases", {
    schema: { body: { type: "object", additionalProperties: false, required: ["title"], properties: { title: { type: "string" }, description: { type: "string" }, subjectIds: { type: "array", items: { type: "string", format: "uuid" } } } } },
  }, async (request, reply) => {
    if (!requireCaseAction(request, reply)) return;
    try {
      const { title, description } = request.body as { title: string; description?: string; subjectIds?: string[] };
      const { userId } = request.authUser!;
      const unitId = request.authUser?.unitId || null;
      const refResult = await query(`SELECT 'DOP-CASE-' || EXTRACT(YEAR FROM NOW())::text || '-' || LPAD(nextval('dopams_case_ref_seq')::text, 6, '0') AS ref`);
      const caseNumber = refResult.rows[0].ref;
      const result = await query(
        `INSERT INTO dopams_case (case_number, title, description, created_by, unit_id) VALUES ($1, $2, $3, $4, $5)
         RETURNING case_id, case_number, title, description, case_type, priority, state_id, unit_id, created_by, created_at`,
        [caseNumber, title, description || null, userId, unitId],
      );
      reply.code(201);
      return { case: result.rows[0] };
    } catch (err) {
      request.log.error(err, "Failed to create case");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to create case" });
    }
  });

  app.get("/api/v1/cases/:id/transitions", {
    schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const result = await query(`SELECT state_id FROM dopams_case WHERE case_id = $1`, [id]);
      if (result.rows.length === 0) return send404(reply, "CASE_NOT_FOUND", "Case not found");
      return { transitions: getAvailableTransitions("dopams_case", result.rows[0].state_id) };
    } catch (err) {
      request.log.error(err, "Failed to fetch case transitions");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to fetch case transitions" });
    }
  });

  app.post("/api/v1/cases/:id/transition", {
    schema: {
      params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", additionalProperties: false, required: ["transitionId"], properties: { transitionId: { type: "string" }, remarks: { type: "string" } } },
    },
  }, async (request, reply) => {
    if (!requireCaseAction(request, reply)) return;
    try {
      const { id } = request.params as { id: string };
      const { transitionId, remarks } = request.body as { transitionId: string; remarks?: string };
      const { userId, roles } = request.authUser!;

      const result = await executeTransition(
        id, "dopams_case", transitionId, userId, "OFFICER", roles, remarks,
      );
      if (!result.success) {
        if (result.error === "ENTITY_NOT_FOUND") return send404(reply, "CASE_NOT_FOUND", "Case not found");
        return sendError(reply, 409, result.error || "TRANSITION_FAILED", "Case transition failed");
      }
      return { success: true, newStateId: result.newStateId };
    } catch (err) {
      request.log.error(err, "Failed to transition case");
      reply.code(500).send({ error: "INTERNAL_ERROR", message: "Failed to transition case" });
    }
  });
}
