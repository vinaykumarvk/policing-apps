// Document routes (LLD FR-005 §6; contracts kavachListDocuments AUTH-KAV-DOC-001 SR-NONE, kavachIngestDocument
// AUTH-KAV-DOC-002 SR-ADMIN + audit document.ingest, kavachGetDocumentExcerpt AUTH-KAV-DOC-003 SR-NONE).
// Authentication is the kavach session hook (401 family); authorisation runs before any body/param handling (403).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { isLlmUnavailableError, logError, logInfo, sendApiError, type LlmProvider } from "@puda/api-core";
import { KavachHttpError, PLATFORM_ADMIN_ROLE, principalFromSession } from "../auth/principal";
import { documentDto, DocumentDuplicateError, DOC_TYPES, ingestDocument, MAX_PDF_BYTES, type DocType, type DocumentRow } from "../documents/ingest";
import { isPdfMagic, PdfRejectedError } from "../documents/pdf-text";
import { QUERY_ROLES } from "../query/kavach-nl-deps";
import type { ObjectStore } from "../storage/object-store";
import { readMultipart, registerMultipart, MultipartError } from "./multipart";

const INGEST_LIMITS = { fileSize: MAX_PDF_BYTES, files: 1, fields: 6, fieldSize: 4096, parts: 7 };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** SR-NONE readers: every officer role, analysts and platform administrators. */
const READ_ROLES = [...QUERY_ROLES, PLATFORM_ADMIN_ROLE];

function requireRoles(request: FastifyRequest, roles: readonly string[]) {
  const p = principalFromSession(request.authUser);
  if (!p) throw new KavachHttpError(401, "AUTHENTICATION_REQUIRED", "Authentication required");
  if (!p.roles.some((r) => roles.includes(r))) throw new KavachHttpError(403, "FORBIDDEN", "Your role cannot use this resource");
  return p;
}

interface DocCursor { t: string; i: string }
function decodeDocCursor(s: string): DocCursor | null {
  try {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(s)) return null;
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as { t?: unknown; i?: unknown };
    if (typeof v.t !== "string" || typeof v.i !== "string" || !UUID_RE.test(v.i) || Number.isNaN(Date.parse(v.t))) return null;
    return { t: v.t, i: v.i };
  } catch {
    return null;
  }
}
const encodeDocCursor = (t: Date, i: string) => Buffer.from(JSON.stringify({ t: new Date(t).toISOString(), i }), "utf8").toString("base64url");

function absoluteHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

export interface DocumentRouteDeps { kavachPool: Pool; store: ObjectStore; llm: LlmProvider }

export async function registerDocumentRoutes(app: FastifyInstance, deps: DocumentRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    await registerMultipart(scope, INGEST_LIMITS);
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof KavachHttpError) return sendApiError(reply, error.statusCode, error.code, error.message, { requestId: String(request.id) });
      // @fastify/rate-limit throws the errorResponseBuilder object (or its default error) — answer 429 RATE_LIMITED
      if ((error as { statusCode?: number }).statusCode === 429) {
        return sendApiError(reply, 429, "RATE_LIMITED", (error as { message?: string }).message || "Too many requests", { requestId: String(request.id) });
      }
      throw error;
    });

    // ── GET /api/v1/documents ──
    scope.get("/api/v1/documents", {
      schema: {
        querystring: {
          type: "object", additionalProperties: false,
          properties: {
            docType: { type: "string", enum: [...DOC_TYPES] }, language: { type: "string", enum: ["en", "te"] },
            limit: { type: "string", pattern: "^[0-9]{1,3}$" }, cursor: { type: "string", maxLength: 200 },
          },
        },
      },
      preValidation: async (request) => { requireRoles(request, READ_ROLES); },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const q = request.query as { docType?: string; language?: string; limit?: string; cursor?: string };
      const requestId = String(request.id);
      const limit = q.limit === undefined ? 50 : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return sendApiError(reply, 400, "VALIDATION_ERROR", "limit must be 1..200", { requestId });
      let cursor: DocCursor | null = null;
      if (q.cursor !== undefined) {
        cursor = decodeDocCursor(q.cursor);
        if (!cursor) return sendApiError(reply, 400, "VALIDATION_ERROR", "cursor is not valid", { requestId });
      }
      const r = await deps.kavachPool.query<DocumentRow>(
        `SELECT d.document_id, d.title, d.doc_type, d.language, d.source_url, d.licence, d.sha256, d.page_count, d.ingested_at,
                (SELECT count(*) FROM kavach.document_chunk c WHERE c.document_id = d.document_id) AS chunk_count
           FROM kavach.document d
          WHERE ($1::text IS NULL OR d.doc_type = $1) AND ($2::text IS NULL OR d.language = $2)
            AND ($3::timestamptz IS NULL OR (d.ingested_at, d.document_id) < ($3::timestamptz, $4::uuid))
          ORDER BY d.ingested_at DESC, d.document_id DESC
          LIMIT $5 + 1`,
        [q.docType ?? null, q.language ?? null, cursor?.t ?? null, cursor?.i ?? null, limit],
      );
      const page = r.rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map(documentDto), nextCursor: r.rows.length > limit && last ? encodeDocCursor(last.ingested_at, last.document_id) : null };
    });

    // ── GET /api/v1/documents/:documentId/excerpts/:chunkId ──
    scope.get("/api/v1/documents/:documentId/excerpts/:chunkId", {
      schema: {
        params: {
          type: "object", required: ["documentId", "chunkId"], additionalProperties: false,
          properties: { documentId: { type: "string", maxLength: 64 }, chunkId: { type: "string", maxLength: 64 } },
        },
      },
      preValidation: async (request) => { requireRoles(request, READ_ROLES); },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const { documentId, chunkId } = request.params as { documentId: string; chunkId: string };
      const requestId = String(request.id);
      if (!UUID_RE.test(documentId) || !UUID_RE.test(chunkId)) return sendApiError(reply, 400, "VALIDATION_ERROR", "documentId and chunkId must be uuids", { requestId });
      const r = await deps.kavachPool.query<{ document_id: string; chunk_id: string; title: string; page_no: number | null; content: string; source_url: string | null }>(
        `SELECT c.document_id, c.chunk_id, d.title, c.page_no, c.content, d.source_url
           FROM kavach.document_chunk c JOIN kavach.document d ON d.document_id = c.document_id
          WHERE c.document_id = $1 AND c.chunk_id = $2`,
        [documentId, chunkId],
      );
      const x = r.rows[0];
      if (!x) return sendApiError(reply, 404, "NOT_FOUND", "Excerpt not found", { requestId });
      return { documentId: x.document_id, chunkId: x.chunk_id, title: x.title, page: x.page_no === null ? null : Number(x.page_no), content: x.content, sourceUrl: x.source_url };
    });

    // ── POST /api/v1/documents (platform administrator; audit document.ingest) ──
    scope.post("/api/v1/documents", {
      config: { auditAction: "document.ingest" },
      preValidation: async (request) => {
        try {
          requireRoles(request, [PLATFORM_ADMIN_ROLE]);
        } catch (err) {
          if (err instanceof KavachHttpError) request.auditDetail = { reason: err.code };
          throw err;
        }
      },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const requestId = String(request.id);
      const p = principalFromSession(request.authUser)!;
      const invalid = (message: string, field: string) => {
        request.auditDetail = { reason: "VALIDATION_ERROR", field };
        return sendApiError(reply, 400, "VALIDATION_ERROR", message, { details: { field }, requestId });
      };
      let form: Awaited<ReturnType<typeof readMultipart>>;
      try {
        form = await readMultipart(request, {
          fileField: "file", fields: ["title", "docType", "language", "sourceUrl", "licence"],
          limits: INGEST_LIMITS,
        });
      } catch (err) {
        if (err instanceof MultipartError) return invalid(err.message, err.field);
        throw err;
      }
      const f = form.fields;
      if (!form.file) return invalid("file is required", "file");
      if (form.file.truncated) return invalid("file exceeds 25 MiB", "file");
      if (!isPdfMagic(form.file.bytes)) return invalid("file is not a PDF", "file");
      const title = (f.title ?? "").trim();
      if (!title || title.length > 300) return invalid("title is required (≤ 300 characters)", "title");
      if (!DOC_TYPES.includes(f.docType as DocType)) return invalid("docType is not valid", "docType");
      if (f.language !== "en" && f.language !== "te") return invalid("language must be en or te", "language");
      const licence = (f.licence ?? "").trim();
      if (licence.length < 3) return invalid("licence is required (public documents only)", "licence");
      const sourceUrl = (f.sourceUrl ?? "").trim() || null;
      if (sourceUrl !== null && !absoluteHttpUrl(sourceUrl)) return invalid("sourceUrl must be an absolute http(s) URL", "sourceUrl");

      try {
        const doc = await ingestDocument(deps, {
          bytes: form.file.bytes, title, docType: f.docType as DocType, language: f.language, sourceUrl, licence, actor: p.username, requestId,
        });
        const { embedMs, ...dto } = doc;
        request.auditDetail = { documentId: dto.documentId, sha256: dto.sha256, pages: dto.pageCount, chunks: dto.chunkCount };
        logInfo("kavach_document_ingest", { documentId: dto.documentId, pages: dto.pageCount, chunks: dto.chunkCount, embedMs, ok: true });
        return reply.code(201).send(dto);
      } catch (err) {
        logInfo("kavach_document_ingest", { ok: false, error: err instanceof Error ? err.name : "error" });
        if (err instanceof DocumentDuplicateError) {
          request.auditDetail = { reason: "DOCUMENT_DUPLICATE" };
          return sendApiError(reply, 409, "DOCUMENT_DUPLICATE", err.message, { requestId });
        }
        if (err instanceof PdfRejectedError) return invalid(err.message, "file");
        if (isLlmUnavailableError(err)) {
          request.auditDetail = { reason: "LLM_UNAVAILABLE" };
          return sendApiError(reply, 503, "LLM_UNAVAILABLE", "The embedding service did not respond; nothing was stored.", { retryAfterS: 5, requestId });
        }
        logError("DOCUMENT_INGEST_FAILED", { requestId, error: err instanceof Error ? err.name : "error", code: (err as { code?: string }).code });
        request.auditDetail = { reason: "INTERNAL_ERROR" };
        return sendApiError(reply, 500, "INTERNAL_ERROR", "An unexpected error occurred", { requestId });
      }
    });
  });
}
