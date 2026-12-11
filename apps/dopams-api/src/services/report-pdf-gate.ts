/**
 * PPB-004 (AM-PPB004): gate for POST /api/v1/reports/generate/pdf, which renders caller-supplied markdown.
 *
 *  - role guard: the roles of the existing report guard (POST /reports/generate: INTELLIGENCE_ANALYST,
 *    SUPERVISORY_OFFICER, ADMINISTRATOR); everyone else 403 FORBIDDEN before the body is validated.
 *  - limits: markdown at most REPORT_PDF_MAX_MARKDOWN characters (400 VALIDATION_ERROR), REPORT_PDF_RATE_LIMIT per user
 *    (429 RATE_LIMITED).
 *  - watermark: every page carries the bilingual DRAFT notice plus requester and timestamp, unless the markdown is
 *    exactly the content of a signed-off DRAFTED_DOCUMENT output (usablePayload + payload.contentHash match); then only
 *    the requester line is printed.
 *  - audit: one audit_event row per generated PDF (REPORT_PDF_GENERATE: who, when, content hash, watermarked), written
 *    before the PDF is sent; a failed write refuses the request. The markdown itself is never logged.
 */
import { createHash, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { SignoffError, usablePayload } from "@puda/ai-signoff";
import { createPdfGenerator, type ReportTemplate } from "@puda/api-integrations";
import { auditPrincipal, inAuditTransaction } from "@puda/api-core";
import { pool, query } from "../db";
import { enqueueAuditEvent } from "../events/audit-events";
import { kickOutboxRelay } from "../events/event-relay";

export const REPORT_PDF_ROLES = ["INTELLIGENCE_ANALYST", "SUPERVISORY_OFFICER", "ADMINISTRATOR"];
export const REPORT_PDF_MAX_MARKDOWN = 100_000;
export const REPORT_PDF_RATE_LIMIT = { max: 10, timeWindow: "1 minute" } as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function contentHashOf(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

/** @fastify/rate-limit route config: keyed per authenticated user; the refusal is 429 RATE_LIMITED. */
export function reportPdfRateLimit() {
  return {
    max: REPORT_PDF_RATE_LIMIT.max,
    timeWindow: REPORT_PDF_RATE_LIMIT.timeWindow,
    keyGenerator: (req: FastifyRequest) => `report-pdf:${req.authUser?.userId ?? req.ip}`,
    errorResponseBuilder: (_req: FastifyRequest, c: { after: string }) => ({
      statusCode: 429,
      code: "RATE_LIMITED",
      error: "RATE_LIMITED",
      message: `Too many PDF requests; try again in ${c.after}`,
    }),
  };
}

/**
 * True only when outputId names a usable (signed-off or informational) DRAFTED_DOCUMENT whose payload contentHash equals
 * the hash of the markdown being rendered. Anything else (unknown, pending, rejected, expired, other type, edited text)
 * is false and the PDF is watermarked. Database failures propagate.
 */
export async function isSignedOffContent(outputId: string | undefined, contentHash: string): Promise<boolean> {
  if (!outputId || !UUID_RE.test(outputId)) return false;
  const client = await pool.connect();
  try {
    const u = await usablePayload(client, outputId);
    return u.outputType === "DRAFTED_DOCUMENT" && (u.payload as { contentHash?: unknown }).contentHash === contentHash;
  } catch (err) {
    if (err instanceof SignoffError) return false;
    throw err;
  } finally {
    client.release();
  }
}

/** Display name of the requester for the page stamp: username (full name), falling back to the user id. */
export async function requesterLabel(userId: string): Promise<string> {
  const r = await query(`SELECT username, full_name FROM user_account WHERE user_id = $1::uuid LIMIT 1`, [userId]).catch(() => ({ rows: [] as any[] }));
  const u = r.rows[0];
  if (!u) return userId;
  return u.full_name && u.full_name !== u.username ? `${u.username} (${u.full_name})` : String(u.username);
}

export interface ReportPdfAudit {
  request: FastifyRequest;
  generationId: string;
  requestedBy: string;
  requestedAt: string;
  contentHash: string;
  markdownChars: number;
  watermarked: boolean;
  signedOffOutputId: string | null;
  reportType?: string;
  caseRef?: string;
}

/** Writes the REPORT_PDF_GENERATE audit row. Throws on failure (the caller refuses the request). */
export async function writeReportPdfAudit(a: ReportPdfAudit): Promise<void> {
  const user = a.request.authUser!;
  // ADR-006 D-P4-4: the audit row and its audit.event.v1 commit together (a failure of either throws, as before).
  await inAuditTransaction(pool, async (client) => {
    const r = await client.query(
    `INSERT INTO audit_event (entity_type, entity_id, event_type, actor_type, actor_id, payload_jsonb, ip_address, request_id, actor_role, response_status, created_at)
     VALUES ('report_pdf', $1::uuid, 'REPORT_PDF_GENERATE', 'OFFICER', $2::uuid, $3::jsonb, $4, $5, $6, 200, $7::timestamptz)
     RETURNING audit_id`,
    [
      a.generationId,
      user.userId,
      JSON.stringify({
        action: "report.pdf.generate",
        requestedBy: a.requestedBy,
        requestedAt: a.requestedAt,
        contentHash: a.contentHash,
        markdownChars: a.markdownChars,
        watermarked: a.watermarked,
        signedOffOutputId: a.signedOffOutputId,
        reportType: a.reportType ?? null,
        caseRef: a.caseRef ?? null,
      }),
      a.request.ip,
      String(a.request.id),
      (user.roles ?? []).join(",") || null,
      a.requestedAt,
    ],
    );
    await enqueueAuditEvent(client, {
      auditId: String(r.rows[0].audit_id),
      action: "report.pdf.generate",
      outcome: "success",
      resourceType: "report_pdf",
      resourceId: a.generationId,
      ...auditPrincipal(user),
      correlationId: String(a.request.id),
    });
  });
  kickOutboxRelay();
}

type TemplateBuilder = (
  markdown: string,
  meta: { title: string; subtitle?: string; referenceNumber?: string; generatedBy?: string },
) => ReportTemplate;

export interface GatedPdfInput {
  markdown: string;
  outputId?: string;
  reportType?: string;
  caseRef?: string;
  title: string;
  subtitle?: string;
}

export interface GatedPdf {
  buffer: Buffer;
  fileName: string;
  watermarked: boolean;
  generationId: string;
}

/**
 * Renders the PDF with the PPB-004 page stamp and writes the audit row. Throws when rendering or the audit write fails
 * (the route answers 500 and no PDF is sent).
 */
export async function renderGatedReportPdf(request: FastifyRequest, input: GatedPdfInput, buildTemplate: TemplateBuilder): Promise<GatedPdf> {
  const contentHash = contentHashOf(input.markdown);
  const signedOff = await isSignedOffContent(input.outputId, contentHash);
  const watermarked = !signedOff;
  const generationId = randomUUID();
  const requestedAt = new Date().toISOString();
  const requestedBy = await requesterLabel(request.authUser!.userId);

  const template = buildTemplate(input.markdown, {
    title: input.title,
    subtitle: input.subtitle,
    referenceNumber: input.caseRef,
    generatedBy: requestedBy,
  });
  template.pageStamp = { draftNotice: watermarked, requestedBy, requestedAt, reference: generationId };
  const buffer = await createPdfGenerator().generate(template);

  await writeReportPdfAudit({
    request,
    generationId,
    requestedBy,
    requestedAt,
    contentHash,
    markdownChars: input.markdown.length,
    watermarked,
    signedOffOutputId: signedOff ? input.outputId! : null,
    reportType: input.reportType,
    caseRef: input.caseRef,
  });

  const safe = (v: string) => v.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const fileName = `${safe(input.reportType || "report")}_${safe(input.caseRef || "unknown")}_${requestedAt.slice(0, 10)}${watermarked ? "_DRAFT" : ""}.pdf`;
  return { buffer, fileName, watermarked, generationId };
}
