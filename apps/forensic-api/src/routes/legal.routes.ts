import { FastifyInstance } from "fastify";
import { addManualMappingGuarded } from "../services/legal-manual-mapping";
import { dataScope } from "../scope-filter";
import { legacySignoffBodySchema, runLegacySignoff, sendOutcome, signoffRateLimit, type SignoffBody } from "@puda/ai-signoff";
import { suggestStatutes, autoMapEntity, getMappings, getStatutes } from "../services/legal-mapper";
import { getClient, query } from "../db";
import { sendError, send404 } from "@puda/api-core";
import { auditRaise, legacyDeps } from "../ai-signoff-audit";
import { raiseLegalMappingOutput } from "../ai-signoff-registry";

const MAPPING_PARAMS = {
  type: "object",
  additionalProperties: false,
  required: ["mappingId"],
  properties: { mappingId: { type: "string", format: "uuid" } },
} as const;

const LEGAL_MAPPER = "system:forensic:legal-mapper";

/** D-17: every sign-off POST/PATCH is limited to 60 / min / user (keyed by the authenticated local user). */
const SIGNOFF_RATE_LIMIT = signoffRateLimit((req) => (req.authUser ? { username: req.authUser.userId } : null));

/** FR-012-legacy §5: the legacy row must exist (404) before the gate is asked; the gate judges everything else. */
async function mappingExists(mappingId: string): Promise<boolean> {
  return (await query(`SELECT 1 FROM legal_mapping WHERE mapping_id = $1`, [mappingId])).rows.length > 0;
}

/** Roles allowed to add an officer-authored (MANUAL) legal mapping (security review S-01). */
const MANUAL_MAPPING_ROLES: readonly string[] = ["SUPERVISOR", "ADMINISTRATOR", "LEGAL_ADVISOR"];

export async function registerLegalRoutes(app: FastifyInstance): Promise<void> {
  // Get all statutes (with optional search)
  app.get("/api/v1/legal/sections", async (request, reply) => {
    try {
      const { q } = request.query as { q?: string };
      const statutes = await getStatutes(q);
      return { statutes };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get statutes");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Suggest statutes based on free text
  app.post("/api/v1/legal/suggest", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { text } = request.body as { text: string };
      if (!text) {
        return { suggestions: [] };
      }
      const suggestions = await suggestStatutes(text);
      return { suggestions };
    } catch (err: unknown) {
      request.log.error(err, "Failed to suggest statutes");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Auto-map entity to legal sections (F-5, API-LEG-006): every AUTO row raises and links its
  // LEGAL_SECTION_SUGGESTION in the same transaction (FR-012-legacy §4.1 pattern A).
  app.post("/api/v1/legal/map", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["entityType", "entityId"],
        properties: {
          entityType: { type: "string" },
          entityId: { type: "string" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { entityType, entityId } = request.body as { entityType: string; entityId: string };
      if (!entityType || !entityId) {
        return sendError(reply, 400, "VALIDATION_ERROR", "entityType and entityId are required");
      }

      let tableName: string, textColumn: string, idColumn: string;
      switch (entityType) {
        case "forensic_case":
          tableName = "forensic_case"; textColumn = "description"; idColumn = "case_id"; break;
        case "forensic_finding":
          tableName = "ai_finding"; textColumn = "description"; idColumn = "finding_id"; break;
        default:
          return sendError(reply, 400, "UNKNOWN_ENTITY_TYPE", `Unknown entity type: ${entityType}`);
      }

      const entityResult = await query(`SELECT ${textColumn} FROM ${tableName} WHERE ${idColumn} = $1`, [entityId]);
      if (entityResult.rows.length === 0) {
        return send404(reply, "NOT_FOUND", "Entity not found");
      }

      const text = entityResult.rows[0][textColumn] || "";
      const client = await getClient();
      const raised: Array<{ outputId: string; subjectRef: string }> = [];
      let mappings: Record<string, unknown>[];
      try {
        await client.query("BEGIN");
        mappings = await autoMapEntity(entityType, entityId, text, client);
        for (const m of mappings) {
          const outputId = await raiseLegalMappingOutput(client, String(m.mapping_id), LEGAL_MAPPER);
          m.ai_output_id = outputId;
          raised.push({ outputId, subjectRef: `legal_mapping:${m.mapping_id}` });
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
      for (const r of raised) {
        await auditRaise({
          ...r,
          outputType: "LEGAL_SECTION_SUGGESTION",
          requestedBy: LEGAL_MAPPER,
          requestId: String(request.id),
          actorUserId: request.authUser?.userId ?? null,
        });
      }
      return { mappings, outputIds: raised.map((r) => r.outputId) };
    } catch (err: unknown) {
      request.log.error(err, "Failed to auto-map entity to legal sections");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Get mappings for an entity (API-LEG-018: status, mappingSource, aiOutputId (null when unlinked), aiOutputStatus)
  app.get("/api/v1/legal/mappings/:entityType/:entityId", {
    schema: {
      params: {
        type: "object",
        additionalProperties: false,
        required: ["entityType", "entityId"],
        properties: { entityType: { type: "string", maxLength: 64 }, entityId: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    try {
      const { entityType, entityId } = request.params as { entityType: string; entityId: string };
      const rows = await getMappings(entityType, entityId);
      const mappings = rows.map((r) => ({
        ...r,
        mappingId: r.mapping_id,
        statuteId: r.statute_id ?? null,
        section: r.section ?? null,
        actName: r.act_name ?? null,
        mappingSource: r.mapping_source,
        status: r.state_id,
        confirmed: r.confirmed === true,
        aiOutputId: r.ai_output_id ?? null,
        aiOutputStatus: r.ai_output_status ?? null,
      }));
      return { mappings };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get legal mappings");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // F-1 / API-LEG-007 — confirm is a sign-off: thin wrapper over signOffAndApply (one confirmed meaning: the registry
  // sets state CONFIRMED + confirmed + approved_by/at). Unlinked AI rows are lazily raised inside the transaction.
  app.patch("/api/v1/legal/mappings/:mappingId/confirm", {
    schema: { params: MAPPING_PARAMS, body: legacySignoffBodySchema() },
    config: { rateLimit: SIGNOFF_RATE_LIMIT },
  }, async (request, reply) => {
    const { mappingId } = request.params as { mappingId: string };
    if (!(await mappingExists(mappingId))) return send404(reply, "NOT_FOUND", "Mapping not found");
    return sendOutcome(reply, await runLegacySignoff(legacyDeps(), request, `legal_mapping:${mappingId}`, request.body as SignoffBody));
  });

  // Add manual mapping (F-4: officer-authored, not gated)
  app.post("/api/v1/legal/mappings", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["entityType", "entityId", "statuteId"],
        properties: {
          entityType: { type: "string" },
          entityId: { type: "string" },
          statuteId: { type: "string" },
        },
      },
    },
  }, async (request, reply) => {
    const scope = dataScope(request); // before try: ScopeError reaches the app error handler (403)
    try {
      const { entityType, entityId, statuteId } = request.body as { entityType: string; entityId: string; statuteId: string };
      if (!entityType || !entityId || !statuteId) {
        return sendError(reply, 400, "VALIDATION_ERROR", "entityType, entityId, and statuteId are required");
      }
      // Security review S-01 (P12): a manual (officer-authored, ungated) mapping is an officer/legal action, and it may not
      // duplicate a pending AI suggestion for the same entity + statute — that suggestion must be signed (or rejected)
      // through the gate instead, so "copy the AI suggestion as MANUAL" cannot bypass the sign-off (FR-012-legacy §5 D-9/F-4/S-9).
      const roles: string[] = request.authUser!.roles || [];
      if (!roles.some((r) => MANUAL_MAPPING_ROLES.includes(r))) {
        return sendError(reply, 403, "FORBIDDEN", "Only officers or legal reviewers can add a manual legal mapping");
      }
      // Security repair P12-R2: canonical entity type (all aliases checked), entity exists + in the caller's
      // jurisdiction (404 otherwise), and the pending-AI check + insert in one transaction under an advisory lock.
      const out = await addManualMappingGuarded({ entityType, entityId, statuteId, userId: request.authUser!.userId, scope });
      if (out.kind === "unknown_type") return sendError(reply, 400, "UNKNOWN_ENTITY_TYPE", `Unknown entity type: ${entityType}`);
      if (out.kind === "not_found") return send404(reply, "NOT_FOUND", "Entity not found");
      if (out.kind === "conflict") {
        return sendError(reply, 409, "CONFLICT", "An AI suggestion for this statute is pending: sign it (approve or reject) instead");
      }
      reply.code(201);
      return out.row;
    } catch (err: unknown) {
      request.log.error(err, "Failed to add manual legal mapping");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // F-3 / API-LEG-010 — reject is a REJECT sign-off with its own basis (rejection_reason = basis); not gated, recorded.
  app.post("/api/v1/legal/mappings/:mappingId/reject", {
    schema: { params: MAPPING_PARAMS, body: legacySignoffBodySchema({ rejectOnly: true }) },
    config: { rateLimit: SIGNOFF_RATE_LIMIT },
  }, async (request, reply) => {
    const { mappingId } = request.params as { mappingId: string };
    if (!(await mappingExists(mappingId))) return send404(reply, "MAPPING_NOT_FOUND", "Mapping not found");
    return sendOutcome(reply, await runLegacySignoff(legacyDeps(), request, `legal_mapping:${mappingId}`, request.body as SignoffBody));
  });

  // F-2 / API-LEG-009 — supervisor approval is a sign-off (rationale = basis; the basis is required).
  app.post("/api/v1/legal/mappings/:mappingId/approve", {
    schema: { params: MAPPING_PARAMS, body: legacySignoffBodySchema() },
    config: { rateLimit: SIGNOFF_RATE_LIMIT },
  }, async (request, reply) => {
    const { mappingId } = request.params as { mappingId: string };
    const roles = request.authUser!.roles || [];
    // existing role guard stays: only SUPERVISOR, ADMINISTRATOR or LEGAL_ADVISOR can approve
    if (!roles.some((r: string) => ["SUPERVISOR", "ADMINISTRATOR", "LEGAL_ADVISOR"].includes(r))) {
      return sendError(reply, 403, "FORBIDDEN", "Supervisor or Legal Advisor role required for approval");
    }
    if (!(await mappingExists(mappingId))) return send404(reply, "MAPPING_NOT_FOUND", "Mapping not found");
    return sendOutcome(reply, await runLegacySignoff(legacyDeps(), request, `legal_mapping:${mappingId}`, request.body as SignoffBody));
  });

  // GET /api/v1/legal/mappings/pending — List pending approval mappings
  app.get("/api/v1/legal/mappings/pending", {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request) => {
    const { limit: rawLimit, offset: rawOffset } = request.query as Record<string, string | undefined>;
    const limit = Math.min(parseInt(rawLimit || "50", 10) || 50, 200);
    const offset = Math.max(parseInt(rawOffset || "0", 10) || 0, 0);
    const result = await query(
      `SELECT m.mapping_id, m.entity_type, m.entity_id, m.statute_id, m.mapping_source,
              m.confidence, m.state_id, m.rationale, m.created_at, m.ai_output_id,
              s.act_name, s.section, s.description AS statute_description,
              COUNT(*) OVER() AS total_count
       FROM legal_mapping m
       JOIN statute_library s ON m.statute_id = s.statute_id
       WHERE m.state_id = 'PENDING_APPROVAL'
       ORDER BY m.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
    return { mappings: result.rows.map(({ total_count, ...r }) => r), total };
  });
}
