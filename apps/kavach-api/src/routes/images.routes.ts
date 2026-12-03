// Image routes (LLD FR-006 §5.1, §5.2; contracts kavachAnalyseImage AUTH-KAV-IMG-001 SR-OWN + audit image.analyse,
// kavachGetImageAnalysis AUTH-KAV-IMG-002 SR-IMAGE-READ). Order on upload: session (hook) → role → IMAGE_POLICY
// (restricted refuses before any part is read, AMB-08) → strict multipart → content sniffing (nothing stored, no vision
// call on rejection) → analyse (vision via the gateway) → store. Audit detail never holds bytes, question or note.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { createHash } from "node:crypto";
import { isLlmUnavailableError, logError, logInfo, sendApiError, type LlmProvider } from "@puda/api-core";
import { KavachHttpError, principalFromSession } from "../auth/principal";
import { analyseImage } from "../images/analyse";
import type { ImagePolicy } from "../images/policy";
import { readImageAnalysis } from "../images/read";
import { checkImage, MAX_IMAGE_BYTES, REJECT_MESSAGES } from "../images/sniff";
import { ImageStructureError } from "../images/strip-metadata";
import { QUERY_ROLES } from "../query/kavach-nl-deps";
import type { ObjectStore } from "../storage/object-store";
import { MultipartError, readMultipart, registerMultipart } from "./multipart";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_LIMITS = { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 3, fieldSize: 4096, parts: 4 };
const FIELD_MAX = 1000;

export interface ImageRouteDeps { kavachPool: Pool; store: ObjectStore; llm: LlmProvider; policy: ImagePolicy; now: () => Date }

/** The data roles (dgp … sho, analyst); platform administrators are refused (AMB-23). userId as the query log keys it. */
function imagePrincipal(request: FastifyRequest) {
  const p = principalFromSession(request.authUser);
  if (!p) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Authentication required");
  if (!p.roles.some((r) => QUERY_ROLES.includes(r))) throw new KavachHttpError(403, "FORBIDDEN", "Your role cannot use image analysis");
  return { userId: p.userId.trim().toLowerCase(), scopePaths: p.scopePaths, roles: p.roles };
}

const sizeBucket = (n: number) => (n < 1_048_576 ? "<1MB" : n <= 5_242_880 ? "1-5MB" : ">5MB");

export async function registerImageRoutes(app: FastifyInstance, deps: ImageRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    await registerMultipart(scope, IMAGE_LIMITS);
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof KavachHttpError) return sendApiError(reply, error.statusCode, error.code, error.message, { requestId: String(request.id) });
      // @fastify/rate-limit throws the errorResponseBuilder object (or its default error) — answer 429 RATE_LIMITED
      if ((error as { statusCode?: number }).statusCode === 429) {
        return sendApiError(reply, 429, "RATE_LIMITED", (error as { message?: string }).message || "Too many requests", { requestId: String(request.id) });
      }
      throw error;
    });

    scope.post("/api/v1/images", {
      // D-6.11: 20/min/user (same builder as the query route); @fastify/rate-limit is registered by createApp
      config: {
        auditAction: "image.analyse",
        rateLimit: {
          max: 20,
          timeWindow: "1 minute",
          keyGenerator: (req: FastifyRequest) => String(principalFromSession(req.authUser)?.userId?.toLowerCase() ?? req.ip),
          errorResponseBuilder: (_req: FastifyRequest, c: { after: string }) => ({
            statusCode: 429, code: "RATE_LIMITED", error: "RATE_LIMITED", message: `Too many uploads; try again in ${c.after}`,
          }),
        },
      } as Record<string, unknown>,
      preValidation: async (request) => {
        try {
          imagePrincipal(request);
        } catch (err) {
          if (err instanceof KavachHttpError) request.auditDetail = { reason: err.code };
          throw err;
        }
      },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const requestId = String(request.id);
      const principal = imagePrincipal(request);
      const t0 = Date.now();
      const line = (outcome: string, extra: Record<string, unknown> = {}) =>
        logInfo("kavach_image", { requestId, outcome, totalMs: Date.now() - t0, ...extra });

      // D-6.1: policy first — nothing is read, stored or sent
      if (deps.policy !== "testing") {
        // security review S-4: drain at most the largest legal upload, then drop the connection
        let drained = 0;
        request.raw.on("data", (c: Buffer) => {
          drained += c.length;
          if (drained > MAX_IMAGE_BYTES + 65_536) request.raw.destroy();
        });
        request.raw.on("error", () => undefined);
        request.raw.resume();
        reply.header("Connection", "close");
        request.auditDetail = { reason: "IMAGE_POLICY_RESTRICTED" };
        line("POLICY_RESTRICTED");
        return sendApiError(reply, 403, "IMAGE_POLICY_RESTRICTED", "Image uploads are refused by the current image policy", { requestId });
      }

      const invalid = (message: string, field: string) => {
        request.auditDetail = { reason: "VALIDATION_ERROR", field };
        return sendApiError(reply, 400, "VALIDATION_ERROR", message, { details: { field }, requestId });
      };
      let form: Awaited<ReturnType<typeof readMultipart<"question" | "language" | "provenanceNote">>>;
      try {
        form = await readMultipart(request, { fileField: "file", fields: ["question", "language", "provenanceNote"] as const, limits: IMAGE_LIMITS });
      } catch (err) {
        if (err instanceof MultipartError) return invalid(err.message, err.field);
        throw err;
      }
      if (!form.file) return invalid("file is required", "file");
      const question = (form.fields.question ?? "").trim() || null;
      if (question !== null && question.length > FIELD_MAX) return invalid(`question must be at most ${FIELD_MAX} characters`, "question");
      const lang = form.fields.language === undefined || form.fields.language === "" ? "en" : form.fields.language;
      if (lang !== "en" && lang !== "te") return invalid("language must be en or te", "language");
      const provenanceNote = (form.fields.provenanceNote ?? "").trim() || null;
      if (provenanceNote !== null && provenanceNote.length > FIELD_MAX) return invalid(`provenanceNote must be at most ${FIELD_MAX} characters`, "provenanceNote");

      const bytes = form.file.bytes;
      const check = checkImage(bytes, { mimeType: form.file.mimetype, filename: form.file.filename }, form.file.truncated);
      if (!check.ok) {
        request.auditOutcome = "DENIED";
        request.auditDetail = {
          reason: check.reason, sizeBytes: bytes.length,
          ...(bytes.length > 0 && !form.file.truncated ? { sha256: createHash("sha256").update(bytes).digest("hex") } : {}),
        };
        line("REJECTED", { reason: check.reason, sizeBucket: sizeBucket(bytes.length) });
        return sendApiError(reply, 422, "IMAGE_REJECTED", REJECT_MESSAGES[check.reason], { reason: check.reason, requestId });
      }

      try {
        const out = await analyseImage(deps, {
          principal, requestId, bytes, mimeType: check.mimeType, ext: check.ext, question, language: lang, provenanceNote,
        });
        const { visionMs, provider: _p, promptVersion, ...dto } = out;
        request.auditDetail = { imageId: dto.imageId, sha256: dto.sha256, mimeType: dto.mimeType, sizeBytes: dto.sizeBytes, visionModel: dto.visionModel };
        line("ANALYSED", { imageId: dto.imageId, mimeType: dto.mimeType, sizeBucket: sizeBucket(dto.sizeBytes), visionMs, model: dto.visionModel, promptVersion });
        return reply.code(201).send(dto);
      } catch (err) {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (err instanceof ImageStructureError) {
          // AM-006-1: metadata cannot be removed from an unwalkable structure → never sent, nothing stored
          request.auditOutcome = "DENIED";
          request.auditDetail = { reason: "CONTENT_MISMATCH", sizeBytes: bytes.length, sha256 };
          line("REJECTED", { reason: "CONTENT_MISMATCH", sizeBucket: sizeBucket(bytes.length) });
          return sendApiError(reply, 422, "IMAGE_REJECTED", REJECT_MESSAGES.CONTENT_MISMATCH, { reason: "CONTENT_MISMATCH", requestId });
        }
        if (isLlmUnavailableError(err)) {
          request.auditDetail = { reason: "LLM_UNAVAILABLE", sha256 };
          line("LLM_UNAVAILABLE", { mimeType: check.mimeType, sizeBucket: sizeBucket(bytes.length), cause: err.cause });
          return sendApiError(reply, 503, "LLM_UNAVAILABLE", "The image analysis service did not respond; nothing was stored.", { retryAfterS: 5, requestId });
        }
        logError("IMAGE_ANALYSE_FAILED", { requestId, error: err instanceof Error ? err.name : "error", code: (err as { code?: string }).code });
        request.auditDetail = { reason: "INTERNAL_ERROR", sha256 };
        line("ERROR", { mimeType: check.mimeType });
        return sendApiError(reply, 500, "INTERNAL_ERROR", "An unexpected error occurred", { requestId });
      }
    });

    scope.get("/api/v1/images/:imageId", {
      schema: { params: { type: "object", required: ["imageId"], additionalProperties: false, properties: { imageId: { type: "string", maxLength: 64 } } } },
      preValidation: async (request) => { imagePrincipal(request); },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const requestId = String(request.id);
      const principal = imagePrincipal(request);
      const { imageId } = request.params as { imageId: string };
      if (!UUID_RE.test(imageId)) return sendApiError(reply, 400, "VALIDATION_ERROR", "imageId must be a uuid", { requestId });
      const dto = await readImageAnalysis(deps, imageId.toLowerCase(), principal);
      if (!dto) return sendApiError(reply, 404, "NOT_FOUND", "Image analysis not found", { requestId });
      return dto;
    });
  });
}
