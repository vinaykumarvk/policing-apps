/**
 * LLM-powered report generation endpoints for DOPAMS.
 *
 * POST /api/v1/reports/generate     — generate markdown report from case data
 * POST /api/v1/reports/generate/pdf — convert markdown to PDF (PPB-004 gate: roles, DRAFT watermark, audit, limits)
 */
import { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { nodePathForUnit, raiseOutput, resolveSignoffPrincipal } from "@puda/ai-signoff";
import { getClient, query } from "../db";
import { auditRaise, legacyDeps } from "../ai-signoff-audit";
import { sendError, send404 } from "../errors";
import { llmComplete, isLlmAvailable } from "../services/llm-provider";
import type { LlmUseCase } from "../services/llm-provider";
import { markdownToReportTemplate } from "../services/markdown-to-template";
import { REPORT_PDF_MAX_MARKDOWN, REPORT_PDF_ROLES, renderGatedReportPdf, reportPdfRateLimit } from "../services/report-pdf-gate";
import { createRoleGuard } from "@puda/api-core";

// ── System prompts per report type ──────────────────────────────────────────

const SYSTEM_PROMPTS: Record<string, string> = {
  case_summary: `You are a senior intelligence analyst for Punjab Police Drug Operations Unit (DOPAMS).
Generate a structured Case Summary Report in markdown format with these sections:
## Overview
## Key Findings
## Subject Profile
## Drug Seizure Details
## Evidence Summary
## Risk Assessment
## Recommendations

Use factual, professional language appropriate for a police intelligence report. Include specific details from the case data provided. Use bullet points for lists. If data is missing for a section, note "No data available" rather than fabricating information.`,

  legal_references: `You are a legal analyst for Punjab Police Drug Operations Unit (DOPAMS).
Generate a Legal References Report in markdown format with these sections:
## Applicable Legal Provisions
Include a markdown table with columns: | Act | Section | Description | Max Penalty |
## Legal Analysis
## Jurisdictional Notes
## Evidentiary Requirements

Reference NDPS Act 1985, Bharatiya Nyaya Sanhita (BNS), Punjab Excise Act, PIT NDPS Act, and other applicable narcotic statutes. Be precise with section numbers. Map offences from the case data to relevant legal provisions.`,

  final_submission: `You are a senior intelligence analyst preparing a court-ready Final Submission Report for Punjab Police DOPAMS Unit.
Generate a comprehensive report in markdown format with these sections:
## Case Summary
## Investigation Methodology
## Subject Background
## Drug Seizure Analysis
## Digital & Physical Evidence
## Applicable Legal Provisions
Include a markdown table with columns: | Act | Section | Offence | Max Penalty |
## Chain of Custody
## Conclusions
## Recommendations

This document must be thorough, precise, and suitable for submission to judicial authorities. Use formal language. Reference specific evidence items, seizure quantities, and investigation details. Note any gaps or limitations.`,
};

const USE_CASE_MAP: Record<string, LlmUseCase> = {
  case_summary: "CASE_SUMMARY",
  legal_references: "LEGAL_REFERENCES",
  final_submission: "FINAL_SUBMISSION",
};

const REPORT_TITLES: Record<string, string> = {
  case_summary: "Case Summary Report",
  legal_references: "Legal References Report",
  final_submission: "Final Submission Report",
};

// ── Helpers ─────────────────────────────────────────────────────────────────

async function gatherCaseData(caseId: string) {
  const caseRes = await query(
    `SELECT * FROM dopams_case WHERE case_id = $1`,
    [caseId],
  );
  if (caseRes.rows.length === 0) return null;

  const caseRow = caseRes.rows[0];

  const [alertsRes, subjectsRes, seizuresRes, evidenceRes, legalRes] = await Promise.all([
    // Alerts linked to case
    query(
      `SELECT alert_id, title, severity, alert_type, state_id, created_at
       FROM alert
       WHERE case_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [caseId],
    ).catch(() => ({ rows: [] })),
    // Subjects linked to case
    query(
      `SELECT s.subject_id, s.subject_ref, s.full_name, s.threat_level, s.offender_status,
              s.primary_drug_type, s.operating_district, s.total_seizures, s.total_cases
       FROM subject s
       WHERE s.subject_id IN (
         SELECT subject_id FROM dopams_case WHERE case_id = $1 AND subject_id IS NOT NULL
         UNION
         SELECT subject_id FROM lead WHERE case_id = $1 AND subject_id IS NOT NULL
       )
       ORDER BY s.threat_level DESC NULLS LAST LIMIT 20`,
      [caseId],
    ).catch(() => ({ rows: [] })),
    // Seizure records linked to case
    query(
      `SELECT seizure_id, seizure_ref, drug_type, quantity_grams, quantity_display,
              seizure_date, seizure_location, fsl_result, recovery_circumstance
       FROM seizure_record
       WHERE case_id = $1
       ORDER BY seizure_date DESC LIMIT 30`,
      [caseId],
    ).catch(() => ({ rows: [] })),
    // Evidence items linked to case
    query(
      `SELECT evidence_id, evidence_type, file_name,
              hash_sha256, collected_at, collected_by
       FROM evidence_item
       WHERE case_id = $1
       ORDER BY collected_at DESC LIMIT 50`,
      [caseId],
    ).catch(() => ({ rows: [] })),
    // Legal mapping rules applied
    query(
      `SELECT lmr.act_name, lmr.section_number, lmr.description, lmr.max_penalty, lmr.rule_code
       FROM legal_mapping_rule lmr
       WHERE lmr.rule_id IN (
         SELECT DISTINCT rule_id FROM case_legal_mapping WHERE case_id = $1
       )
       ORDER BY lmr.act_name, lmr.section_number`,
      [caseId],
    ).catch(() => ({ rows: [] })),
  ]);

  return {
    case: caseRow,
    alerts: alertsRes.rows,
    subjects: subjectsRes.rows,
    seizures: seizuresRes.rows,
    evidence: evidenceRes.rows,
    legalMappings: legalRes.rows,
  };
}

function buildUserPrompt(data: NonNullable<Awaited<ReturnType<typeof gatherCaseData>>>): string {
  const c = data.case;
  let prompt = `# Case Data\n\n`;
  prompt += `**Case Number:** ${c.case_number || "N/A"}\n`;
  prompt += `**Title:** ${c.title || "Untitled"}\n`;
  prompt += `**Type:** ${c.case_type || "N/A"}\n`;
  prompt += `**Status:** ${c.state_id || "N/A"}\n`;
  prompt += `**Priority:** ${c.priority || "N/A"}\n`;
  prompt += `**Created:** ${c.created_at || "N/A"}\n`;
  if (c.description) prompt += `**Description:** ${c.description}\n`;
  prompt += `\n`;

  if (data.subjects.length > 0) {
    prompt += `## Linked Subjects (${data.subjects.length})\n\n`;
    for (const s of data.subjects) {
      prompt += `- **${s.full_name}** (Ref: ${s.subject_ref}, Threat: ${s.threat_level || "N/A"}, Status: ${s.offender_status || "N/A"}, Drug: ${s.primary_drug_type || "N/A"}, District: ${s.operating_district || "N/A"}, Total Cases: ${s.total_cases || 0})\n`;
    }
    prompt += `\n`;
  }

  if (data.seizures.length > 0) {
    prompt += `## Drug Seizures (${data.seizures.length})\n\n`;
    for (const sz of data.seizures) {
      prompt += `- **${sz.drug_type || "Unknown"}**: ${sz.quantity_display || sz.quantity_grams + "g"} (Ref: ${sz.seizure_ref || "N/A"}, Date: ${sz.seizure_date || "N/A"}, Location: ${sz.seizure_location || "N/A"}, FSL: ${sz.fsl_result || "Pending"})\n`;
    }
    prompt += `\n`;
  }

  if (data.alerts.length > 0) {
    prompt += `## Linked Alerts (${data.alerts.length})\n\n`;
    for (const a of data.alerts) {
      prompt += `- **${a.title}** (Severity: ${a.severity}, Type: ${a.alert_type || "N/A"}, Status: ${a.state_id}, Created: ${a.created_at})\n`;
    }
    prompt += `\n`;
  }

  if (data.evidence.length > 0) {
    prompt += `## Evidence Items (${data.evidence.length})\n\n`;
    for (const e of data.evidence) {
      prompt += `- **${e.evidence_type || "Document"}**: ${e.file_name || "N/A"} (Hash: ${e.hash_sha256 || "N/A"}, Collected: ${e.collected_at || "N/A"} by ${e.collected_by || "N/A"})\n`;
    }
    prompt += `\n`;
  }

  if (data.legalMappings.length > 0) {
    prompt += `## Legal Provisions Applied\n\n`;
    for (const lm of data.legalMappings) {
      prompt += `- **${lm.act_name}** Section ${lm.section_number}: ${lm.description || "N/A"} (Max Penalty: ${lm.max_penalty || "N/A"})\n`;
    }
    prompt += `\n`;
  }

  prompt += `\nGenerate the report based on the above case data.`;
  return prompt;
}

// ── Route Registration ──────────────────────────────────────────────────────

export async function registerReportGenerateRoutes(app: FastifyInstance) {
  const requireReportAction = createRoleGuard(["INTELLIGENCE_ANALYST", "SUPERVISORY_OFFICER", "ADMINISTRATOR"]);
  // PPB-004: same role set as requireReportAction (REPORT_PDF_ROLES), run in preValidation so a denied caller gets 403 first
  const requireReportPdfRole = createRoleGuard(REPORT_PDF_ROLES);
  /**
   * POST /api/v1/reports/generate
   * Generate a markdown report from case data using LLM.
   */
  app.post("/api/v1/reports/generate", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["caseId", "reportType"],
        properties: {
          caseId: { type: "string", format: "uuid" },
          reportType: { type: "string", enum: ["case_summary", "legal_references", "final_submission"] },
        },
      },
    },
  }, async (request, reply) => {
    if (!requireReportAction(request, reply)) return;
    const { caseId, reportType } = request.body as { caseId: string; reportType: string };

    if (!SYSTEM_PROMPTS[reportType]) {
      return sendError(reply, 400, "VALIDATION_ERROR", `Invalid reportType. Must be one of: ${Object.keys(SYSTEM_PROMPTS).join(", ")}`);
    }

    const available = await isLlmAvailable();
    if (!available) {
      return sendError(reply, 503, "LLM_UNAVAILABLE", "No LLM provider is configured. Please configure an API key in Settings > Model Admin.");
    }

    const caseData = await gatherCaseData(caseId);
    if (!caseData) {
      return send404(reply, "Case not found");
    }

    const userPrompt = buildUserPrompt(caseData);
    const start = Date.now();

    const result = await llmComplete({
      messages: [
        { role: "system", content: SYSTEM_PROMPTS[reportType] },
        { role: "user", content: userPrompt },
      ],
      maxTokens: 4096,
      temperature: 0.3,
      useCase: USE_CASE_MAP[reportType],
      entityType: "case",
      entityId: caseId,
    });

    if (!result) {
      return sendError(reply, 502, "LLM_GENERATION_FAILED", "LLM generation failed. Please try again or check provider configuration.");
    }

    // D-14 (FR-012-legacy §5, API-LEG-013): the generated text is an AI output — raise a DRAFTED_DOCUMENT (payload =
    // contentHash + title, sources = the case; requested by the officer) and return its outputId. It is not linked to
    // any row (DOPAMS persists no generated report); a sign-off happens through the generic sign-off routes.
    const principal = await resolveSignoffPrincipal(legacyDeps().pool, request);
    let outputId: string | null = null;
    if (principal) {
      const client = await getClient();
      try {
        await client.query("BEGIN");
        const unit = await client.query(`SELECT unit_id FROM dopams_case WHERE case_id = $1`, [caseId]);
        const raised = await raiseOutput(client, {
          app: "dopams",
          outputType: "DRAFTED_DOCUMENT",
          subjectRef: null,
          nodePath: await nodePathForUnit(client, unit.rows[0]?.unit_id ?? null),
          payload: {
            contentHash: createHash("sha256").update(result.content, "utf8").digest("hex"),
            title: `${reportType}: ${caseData.case.title || caseData.case.case_id}`,
          },
          sources: [{ type: "dopams_case", id: caseId }],
          modelRef: `${result.provider ?? "llm"}:${result.model ?? "unknown"}`,
          requestedBy: principal.username,
        });
        outputId = raised.outputId;
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        request.log.error({ code: (err as { code?: string }).code }, "Failed to raise DRAFTED_DOCUMENT output");
        return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
      } finally {
        client.release();
      }
      await auditRaise({ outputId, outputType: "DRAFTED_DOCUMENT", subjectRef: "", requestedBy: principal.username, requestId: String(request.id), actorUserId: request.authUser?.userId ?? null });
    }

    return reply.send({
      outputId,
      outputIds: outputId ? [outputId] : [],
      markdown: result.content,
      reportType,
      caseRef: caseData.case.case_number || caseData.case.case_id,
      caseTitle: caseData.case.title || "Untitled Case",
      provider: result.provider,
      model: result.model,
      latencyMs: Date.now() - start,
    });
  });

  /**
   * POST /api/v1/reports/generate/pdf — PPB-004 (AM-PPB004, API-LEG-019)
   * Render markdown to PDF. Report roles only (403 before validation), markdown <= REPORT_PDF_MAX_MARKDOWN chars,
   * REPORT_PDF_RATE_LIMIT per user (429). Every page carries the bilingual DRAFT notice + requester + timestamp unless
   * outputId names a signed-off DRAFTED_DOCUMENT whose contentHash equals the markdown's. One REPORT_PDF_GENERATE audit
   * row (hash, never the text) is written before the PDF is sent.
   */
  app.post("/api/v1/reports/generate/pdf", {
    config: { rateLimit: reportPdfRateLimit(), auditOmitBody: true },
    preValidation: async (request, reply) => {
      if (!requireReportPdfRole(request, reply)) return reply;
    },
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["markdown"],
        properties: {
          markdown: { type: "string", minLength: 1, maxLength: REPORT_PDF_MAX_MARKDOWN },
          reportType: { type: "string", maxLength: 100 },
          caseRef: { type: "string", maxLength: 200 },
          title: { type: "string", maxLength: 500 },
          outputId: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    const { markdown, reportType, caseRef, title, outputId } = request.body as {
      markdown: string;
      reportType?: string;
      caseRef?: string;
      title?: string;
      outputId?: string;
    };
    try {
      const pdf = await renderGatedReportPdf(request, {
        markdown, outputId, reportType, caseRef,
        title: title || REPORT_TITLES[reportType || ""] || "Report",
        subtitle: reportType ? REPORT_TITLES[reportType] : undefined,
      }, markdownToReportTemplate);
      return reply
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", `attachment; filename="${pdf.fileName}"`)
        .header("X-Report-Watermarked", pdf.watermarked ? "true" : "false")
        .header("X-Report-Generation-Id", pdf.generationId)
        .send(pdf.buffer);
    } catch (err) {
      request.log.error({ error: (err as Error)?.message, metric: "report_pdf_failed_total" }, "report PDF generation failed");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
