import { FastifyInstance } from "fastify";
import { submitOcrJob, getOcrJob, getOcrJobsByEvidence } from "../services/ocr-processor";
import { sendError, send400, send404 } from "../errors";
import { createRoleGuard } from "@puda/api-core";
import { query } from "../db";

export async function registerOcrRoutes(app: FastifyInstance): Promise<void> {
  const requireOcrSubmit = createRoleGuard(["INTELLIGENCE_ANALYST", "ADMINISTRATOR"]);

  // Submit OCR job for a document / evidence item
  // FR-03: Accepts language parameter (te/en/hi) and confidence_threshold
  app.post("/api/v1/ocr/submit", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId"],
        properties: {
          evidenceId: { type: "string", format: "uuid" },
          language: { type: "string", enum: ["en", "hi", "te"], default: "en" },
          confidenceThreshold: { type: "number", minimum: 0, maximum: 1, default: 0.7 },
          // FR-03 AC-03 tier thresholds (LLD FR-001 FX-14)
          highThreshold: { type: "number", minimum: 0, maximum: 1 },
          lowThreshold: { type: "number", minimum: 0, maximum: 1 },
        },
      },
    },
  }, async (request, reply) => {
    if (!requireOcrSubmit(request, reply)) return;
    try {
      const { evidenceId, language, confidenceThreshold, highThreshold, lowThreshold } =
        request.body as { evidenceId: string; language?: string; confidenceThreshold?: number; highThreshold?: number; lowThreshold?: number };
      if (!evidenceId) {
        return send400(reply, "VALIDATION_ERROR", "evidenceId is required");
      }
      const high = highThreshold ?? confidenceThreshold ?? 0.7;
      if (lowThreshold !== undefined && lowThreshold > high) {
        return send400(reply, "VALIDATION_ERROR", "lowThreshold must not exceed highThreshold");
      }
      const userId = request.authUser?.userId || "";
      const result = await submitOcrJob(evidenceId, userId, {
        language: language || "en",
        confidenceThreshold: high,
        lowThreshold,
      });
      reply.code(201);
      return result;
    } catch (err: unknown) {
      request.log.error(err, "Failed to submit OCR job");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Get OCR job status by job ID
  app.get("/api/v1/ocr/:jobId", {
    schema: {
      params: {
        type: "object",
        required: ["jobId"],
        properties: {
          jobId: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { jobId } = request.params as { jobId: string };
      const job = await getOcrJob(jobId);
      if (!job) {
        return send404(reply, "NOT_FOUND", "OCR job not found");
      }
      return job;
    } catch (err: unknown) {
      request.log.error(err, "Failed to get OCR job");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // FR-03 AC-05: Get versioned OCR assertions for an evidence item
  app.get("/api/v1/ocr/assertions/:evidenceId", {
    schema: {
      params: {
        type: "object",
        required: ["evidenceId"],
        properties: { evidenceId: { type: "string", format: "uuid" } },
      },
    },
  }, async (request, reply) => {
    try {
      const { evidenceId } = request.params as { evidenceId: string };
      const result = await query(
        `SELECT assertion_id, evidence_id, job_id, assertion_text, confidence, status,
                assertion_version, previous_assertion_id, created_at
         FROM ocr_assertion
         WHERE evidence_id = $1
         ORDER BY assertion_version DESC`,
        [evidenceId],
      );
      return { assertions: result.rows };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get OCR assertions");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Get all OCR jobs for a document / evidence item
  app.get("/api/v1/ocr/evidence/:evidenceId", {
    schema: {
      params: {
        type: "object",
        required: ["evidenceId"],
        properties: {
          evidenceId: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { evidenceId } = request.params as { evidenceId: string };
      const jobs = await getOcrJobsByEvidence(evidenceId);
      return { jobs };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get OCR jobs for evidence");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
