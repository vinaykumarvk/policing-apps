import { FastifyInstance } from "fastify";
import { query } from "../db";
import { send400, send404, sendError } from "@puda/api-core";
import { crossPlatformLink, upsertActor } from "../services/actor-aggregator";
import { classifyContentWithTaxonomy } from "../services/classifier";

export async function registerActorRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /api/v1/actors
   * Paginated list of social media actors, filterable by repeat offender status and risk score.
   */
  app.get("/api/v1/actors", {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          is_repeat_offender: { type: "string", maxLength: 10 },
          min_risk_score: { type: "number", minimum: 0, maximum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { is_repeat_offender, min_risk_score, limit: rawLimit, offset: rawOffset } =
        request.query as { is_repeat_offender?: string; min_risk_score?: number; limit?: number; offset?: number };

      const limit = Math.min(Math.max(rawLimit ?? 50, 1), 200);
      const offset = Math.max(rawOffset ?? 0, 0);
      const isRepeatOffender = is_repeat_offender === undefined ? null : is_repeat_offender === "true";
      const minRisk = min_risk_score ?? 0;

      const result = await query(
        `SELECT actor_id, handles, display_name, risk_score, total_flagged_posts,
                is_repeat_offender, is_active, first_seen_at, last_seen_at, created_at,
                COUNT(*) OVER() AS total_count
         FROM actor_account
         WHERE is_active = TRUE
           AND ($1::boolean IS NULL OR is_repeat_offender = $1)
           AND risk_score >= $2
         ORDER BY risk_score DESC, last_seen_at DESC
         LIMIT $3 OFFSET $4`,
        [isRepeatOffender, minRisk, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
      return { actors: result.rows.map(({ total_count, ...r }) => r), total };
    } catch (err: unknown) {
      request.log.error(err, "Failed to list actors");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  /**
   * GET /api/v1/actors/:id
   * Retrieve a single actor by ID.
   */
  app.get("/api/v1/actors/:id", {
    schema: {
      params: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const result = await query(
        `SELECT actor_id, handles, display_name, risk_score, total_flagged_posts,
                is_repeat_offender, is_active, first_seen_at, last_seen_at,
                metadata_jsonb, created_at, updated_at
         FROM actor_account WHERE actor_id = $1`,
        [id],
      );
      if (result.rows.length === 0) {
        return send404(reply, "ACTOR_NOT_FOUND", "Actor not found");
      }
      return { actor: result.rows[0] };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get actor");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  /**
   * GET /api/v1/actors/:id/posts
   * Retrieve content items linked to a given actor.
   */
  app.get("/api/v1/actors/:id/posts", {
    schema: {
      params: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } },
      },
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { limit: rawLimit, offset: rawOffset } = request.query as { limit?: number; offset?: number };
      const limit = Math.min(Math.max(rawLimit ?? 50, 1), 200);
      const offset = Math.max(rawOffset ?? 0, 0);

      // Verify actor exists
      const actorCheck = await query(`SELECT actor_id FROM actor_account WHERE actor_id = $1`, [id]);
      if (actorCheck.rows.length === 0) {
        return send404(reply, "ACTOR_NOT_FOUND", "Actor not found");
      }

      const result = await query(
        `SELECT ci.content_id, ci.platform, ci.author_handle, ci.author_name,
                ci.content_text, ci.content_url, ci.language, ci.sentiment,
                ci.threat_score, ci.published_at, ci.ingested_at,
                COUNT(*) OVER() AS total_count
         FROM content_item ci
         WHERE ci.actor_id = $1
         ORDER BY ci.published_at DESC
         LIMIT $2 OFFSET $3`,
        [id, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
      return { posts: result.rows.map(({ total_count, ...r }) => r), total };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get actor posts");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  /**
   * POST /api/v1/actors/:id/recalculate-risk — FR-07 AC-03/05
   * Re-classify all content items for an actor and recalculate aggregate risk score.
   */
  app.post("/api/v1/actors/:id/recalculate-risk", {
    schema: {
      params: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };

      const actorCheck = await query(`SELECT actor_id, total_flagged_posts, is_repeat_offender FROM actor_account WHERE actor_id = $1`, [id]);
      if (actorCheck.rows.length === 0) {
        return send404(reply, "ACTOR_NOT_FOUND", "Actor not found");
      }

      // Fetch content items for this actor (capped at 2000 to prevent unbounded queries)
      const contentResult = await query(
        `SELECT content_id, content_text, threat_score FROM content_item WHERE actor_id = $1 ORDER BY published_at DESC LIMIT 2000`,
        [id],
      );

      let totalRisk = 0;
      let classifiedCount = 0;

      // Process in batches to avoid N+1 query storm
      const BATCH_SIZE = 50;
      for (let i = 0; i < contentResult.rows.length; i += BATCH_SIZE) {
        const batch = contentResult.rows.slice(i, i + BATCH_SIZE);
        const classifications = await Promise.all(
          batch.map(item => classifyContentWithTaxonomy(item.content_text || "")),
        );

        for (let j = 0; j < batch.length; j++) {
          const item = batch[j];
          const classification = classifications[j];
          totalRisk += classification.riskScore;
          classifiedCount++;

          await query(
            `INSERT INTO classification_result (entity_type, entity_id, category, risk_score, risk_factors, taxonomy_version_id)
             VALUES ('sm_content', $1, $2, $3, $4, $5)
             ON CONFLICT (entity_type, entity_id) DO UPDATE SET
               category = $2, risk_score = $3, risk_factors = $4, taxonomy_version_id = $5, updated_at = now()
             WHERE classification_result.review_status IS DISTINCT FROM 'REVIEWED'`, // P12-R6: signed rows keep the signed content
            [item.content_id, classification.category, classification.riskScore, JSON.stringify(classification.factors), classification.taxonomyVersionId || null],
          );
        }
      }

      // Compute new aggregate risk score
      const avgRisk = classifiedCount > 0 ? Math.round((totalRisk / classifiedCount) * 100) / 100 : 0;

      // FR-07: Actor history bonus
      const flaggedPosts = parseInt(actorCheck.rows[0].total_flagged_posts, 10) || 0;
      const isRepeat = actorCheck.rows[0].is_repeat_offender === true;
      const historyBonus = (isRepeat || flaggedPosts >= 3) ? Math.min(flaggedPosts * 5, 30) : 0;
      const finalRisk = Math.min(100, Math.round((avgRisk + historyBonus) * 100) / 100);

      // Update actor risk_score
      await query(
        `UPDATE actor_account SET risk_score = $1, updated_at = NOW() WHERE actor_id = $2`,
        [finalRisk, id],
      );

      return {
        actorId: id,
        classifiedItems: classifiedCount,
        averageRisk: avgRisk,
        historyBonus,
        newRiskScore: finalRisk,
      };
    } catch (err: unknown) {
      request.log.error(err, "Failed to recalculate actor risk");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  /**
   * POST /api/v1/actors — ADR-006 D-P5-2: upsert an actor by (platform, handle) through upsertActor (same permission as
   * the other actor writes). 201 {actor_id} when created, 200 {actor_id} when the handle already belonged to an actor.
   * The write and its entity.observed.v1 commit together (actor-aggregator); the handle is never logged.
   */
  app.post("/api/v1/actors", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["platform", "handle"],
        properties: {
          platform: { type: "string", minLength: 1, maxLength: 64, pattern: "\\S" },
          handle: { type: "string", minLength: 1, maxLength: 256, pattern: "\\S" },
          display_name: { type: "string", minLength: 1, maxLength: 256 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { platform, handle, display_name } = request.body as { platform: string; handle: string; display_name?: string };
      const r = await upsertActor(platform.trim(), handle.trim(), display_name?.trim() || undefined, {
        actorSub: request.authUser?.userId,
        correlationId: String(request.id),
      });
      reply.code(r.created ? 201 : 200);
      return { actor_id: r.actorId };
    } catch (err: unknown) {
      request.log.error({ err: { message: (err as Error)?.message, code: (err as { code?: string })?.code } }, "Failed to upsert actor");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  /**
   * POST /api/v1/actors/link
   * Cross-platform link: merge two actor records. Survivor is chosen by earliest first_seen_at.
   */
  app.post("/api/v1/actors/link", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["actorIdA", "actorIdB"],
        properties: {
          actorIdA: { type: "string", format: "uuid" },
          actorIdB: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { actorIdA, actorIdB } = request.body as { actorIdA: string; actorIdB: string };

      if (actorIdA === actorIdB) {
        return send400(reply, "SAME_ACTOR", "actorIdA and actorIdB must be different");
      }

      const result = await crossPlatformLink(actorIdA, actorIdB, { actorSub: request.authUser?.userId, correlationId: String(request.id) });
      return { link: result };
    } catch (err: unknown) {
      const e = err as Error & { code?: string };
      if (e.code === "ACTOR_A_NOT_FOUND") return send404(reply, "ACTOR_A_NOT_FOUND", "Actor A not found");
      if (e.code === "ACTOR_B_NOT_FOUND") return send404(reply, "ACTOR_B_NOT_FOUND", "Actor B not found");
      request.log.error(err, "Failed to cross-platform link actors");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
