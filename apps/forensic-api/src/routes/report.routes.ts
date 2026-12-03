import { FastifyInstance } from "fastify";
import { getClient, query } from "../db";
import { sendError, send404 } from "../errors";
import { executeTransition, setReportPublishHandler, type TransitionResult } from "../workflow-bridge";
import { getAvailableTransitions } from "../workflow-bridge/transitions";
import { STEPUP_AUDIT_CONSUME, writeStepUpAudit } from "../workflow-bridge/audit-writer";
import { createPdfGenerator, createDocxGenerator } from "@puda/api-integrations";
import { createRoleGuard, sendApiError } from "@puda/api-core";
import { dataScope, scopeSlot } from "../scope-filter";
import { LEGACY_SIGNOFF_PROPERTIES, runLegacySignoff, sendOutcome, type Decision } from "@puda/ai-signoff";
import { auditRaise, legacyDeps } from "../ai-signoff-audit";
import { raiseReportOutput } from "../ai-signoff-registry";

/** F-7: transitions of an ai_assisted report that are sign-offs (APPROVE ⇔ CONCUR, REJECT ⇔ REJECT). */
const REPORT_SIGNOFF_TRANSITIONS: Record<string, "approve" | "reject"> = { APPROVE: "approve", REJECT: "reject" };

const requireReportPublish = createRoleGuard(["SUPERVISOR", "ADMINISTRATOR", "PLATFORM_ADMINISTRATOR"]);

/** FR-015 WP-5 / FR-001 R-5 (PC-001): the step-up action a PUBLISH consumes. */
const REPORT_PUBLISH_STEPUP = "report_publish";
const PUBLISH_ROLES = ["SUPERVISOR", "ADMINISTRATOR", "PLATFORM_ADMINISTRATOR"];

/**
 * PUBLISH with the MFA step-up (LLD FR-015 WP-5, §5 Transactions). Registered with the workflow bridge as the only
 * way any caller (this route, POST /api/v1/tasks/:id/action, …) reaches PUBLISHED. In ONE transaction:
 *   1. lock the report row and re-read its state (a stale best-effort read can never skip the checks);
 *   2. re-check the publish role guard and the FR-11 AC-04 unreviewed-findings rule on the locked state;
 *   3. lock the caller's newest unexpired `stepup_session` row for report_publish (FOR UPDATE) — none → ROLLBACK,
 *      MFA_REQUIRED (details.action = report_publish), report state unchanged;
 *   4. run the transition on the same client, delete the step-up row (single use), COMMIT.
 * A failed transition rolls back, so the row survives for a retry. Concurrent publishes serialise on the row lock and
 * the loser finds no row. From a state where PUBLISH is not available the result is INVALID_STATE (409), as before.
 */
async function publishWithStepUp(
  reportId: string, transitionId: string, userId: string, roles: string[], remarks?: string,
): Promise<TransitionResult> {
  const client = await getClient();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const report = await client.query(`SELECT state_id, case_id FROM report WHERE report_id = $1 FOR UPDATE`, [reportId]);
    if (report.rows.length === 0) {
      await client.query("ROLLBACK");
      return { success: false, error: "ENTITY_NOT_FOUND" };
    }
    const publishable = getAvailableTransitions("forensic_report", report.rows[0].state_id)
      .some((t) => t.transitionId === transitionId && t.toStateId === "PUBLISHED");
    if (!publishable) {
      await client.query("ROLLBACK");
      return { success: false, error: "INVALID_STATE" };
    }
    if (!roles.some((r) => PUBLISH_ROLES.includes(r))) {
      await client.query("ROLLBACK");
      return { success: false, error: "FORBIDDEN" };
    }
    const unreviewed = await client.query(
      `SELECT COUNT(*) AS unreviewed_count FROM ai_finding WHERE case_id = $1 AND state_id = 'UNREVIEWED'`,
      [report.rows[0].case_id],
    );
    if (parseInt(unreviewed.rows[0].unreviewed_count, 10) > 0) {
      await client.query("ROLLBACK");
      return { success: false, error: "UNREVIEWED_FINDINGS" };
    }
    const stepup_session = await client.query(
      `SELECT session_id FROM stepup_session
        WHERE user_id = $1 AND action_type = $2 AND expires_at > now()
        ORDER BY verified_at DESC LIMIT 1 FOR UPDATE`,
      [userId, REPORT_PUBLISH_STEPUP],
    );
    if (stepup_session.rows.length === 0) {
      await client.query("ROLLBACK");
      return { success: false, error: "MFA_REQUIRED", details: { action: REPORT_PUBLISH_STEPUP } };
    }
    const result = await executeTransition(
      reportId, "forensic_report", transitionId, userId, "OFFICER", roles, remarks, undefined, client,
    );
    if (!result.success) {
      await client.query("ROLLBACK");
      return result;
    }
    await client.query(`DELETE FROM stepup_session WHERE session_id = $1`, [stepup_session.rows[0].session_id]);
    // Audited in the same transaction: which step-up authorised which publish.
    await writeStepUpAudit(client, {
      action: STEPUP_AUDIT_CONSUME,
      stepupSessionId: stepup_session.rows[0].session_id,
      actorUserId: userId,
      detail: { action: REPORT_PUBLISH_STEPUP, reportId, transitionId },
    });
    await client.query("COMMIT");
    // Which step-up authorised the publish (never a token or code).
    console.info(JSON.stringify({ event: "report_publish_stepup_consumed", reportId, userId, stepupSessionId: stepup_session.rows[0].session_id }));
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

setReportPublishHandler(publishWithStepUp);

function buildReportTemplate(report: Record<string, any>) {
  const content = report.content_jsonb || {};
  const sections: Array<{ type: "text" | "table" | "keyValue"; title?: string; content?: string; entries?: Array<{ label: string; value: string }>; headers?: string[]; rows?: string[][] }> = [];

  sections.push({
    type: "keyValue" as const,
    title: "Report Details",
    entries: [
      { label: "Report ID", value: report.report_id },
      { label: "Reference", value: report.report_ref || "N/A" },
      { label: "Type", value: report.report_type || "N/A" },
      { label: "State", value: report.state_id },
      { label: "Created By", value: report.created_by },
      { label: "Created At", value: String(report.created_at) },
    ],
  });

  if (content.summary) {
    sections.push({ type: "text" as const, title: "Summary", content: content.summary });
  }
  if (content.findings && Array.isArray(content.findings)) {
    sections.push({
      type: "table" as const,
      title: "Findings",
      headers: ["#", "Finding", "Severity"],
      rows: content.findings.map((f: any, i: number) => [String(i + 1), f.description || String(f), f.severity || "N/A"]),
    });
  }
  if (content.conclusion) {
    sections.push({ type: "text" as const, title: "Conclusion", content: content.conclusion });
  }

  // Fallback: dump remaining content as text
  const knownKeys = new Set(["summary", "findings", "conclusion"]);
  const extraKeys = Object.keys(content).filter((k) => !knownKeys.has(k));
  if (extraKeys.length > 0) {
    const extra = Object.fromEntries(extraKeys.map((k) => [k, content[k]]));
    sections.push({ type: "text" as const, title: "Additional Data", content: JSON.stringify(extra, null, 2) });
  }

  return {
    header: {
      title: report.title,
      subtitle: `Forensic Report — ${report.report_ref || report.report_id}`,
      department: "E-Forensic Lab",
      generatedAt: new Date().toISOString(),
      generatedBy: report.created_by,
      referenceNumber: report.report_ref,
    },
    sections,
    footer: {
      text: "Generated by E-Forensic Lab Management System",
      confidentiality: "CONFIDENTIAL — For authorized personnel only",
      pageNumbers: true,
    },
    watermark: report.state_id === "DRAFT" ? "DRAFT" : undefined,
  };
}

function applyRedaction(text: string, rules: Array<{ pattern: string; replacement: string }>): string {
  let result = text;
  for (const rule of rules) {
    try {
      const regex = new RegExp(rule.pattern, "gi");
      result = result.replace(regex, rule.replacement || "[REDACTED]");
    } catch {
      // Invalid regex — skip this rule
    }
  }
  return result;
}

function redactTemplate(template: ReturnType<typeof buildReportTemplate>, rules: Array<{ pattern: string; replacement: string }>) {
  for (const section of template.sections) {
    if (section.content) {
      section.content = applyRedaction(section.content, rules);
    }
    if (section.entries) {
      for (const entry of section.entries) {
        entry.value = applyRedaction(entry.value, rules);
      }
    }
    if (section.rows) {
      section.rows = section.rows.map((row) => row.map((cell) => applyRedaction(cell, rules)));
    }
  }
  return template;
}

export async function registerReportRoutes(app: FastifyInstance): Promise<void> {
  // Redaction profile CRUD
  app.get("/api/v1/redaction-profiles", async (request) => {
    const result = await query(
      `SELECT profile_id, profile_name, rules, is_active, created_by, created_at FROM redaction_profile WHERE is_active = TRUE ORDER BY profile_name`,
    );
    return { profiles: result.rows };
  });

  app.post("/api/v1/redaction-profiles", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["profileName", "rules"],
        properties: {
          profileName: { type: "string" },
          rules: { type: "array", items: { type: "object", required: ["pattern", "replacement"], properties: { pattern: { type: "string" }, replacement: { type: "string" } } } },
        },
      },
    },
  }, async (request, reply) => {
    const { profileName, rules } = request.body as { profileName: string; rules: Array<{ pattern: string; replacement: string }> };
    const { userId } = request.authUser!;
    const result = await query(
      `INSERT INTO redaction_profile (profile_name, rules, created_by) VALUES ($1, $2, $3)
       RETURNING profile_id, profile_name, rules, is_active, created_at`,
      [profileName, JSON.stringify(rules), userId],
    );
    reply.code(201);
    return { profile: result.rows[0] };
  });

  app.delete("/api/v1/redaction-profiles/:profileId", {
    schema: { params: { type: "object", required: ["profileId"], properties: { profileId: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const { profileId } = request.params as { profileId: string };
    const result = await query(`UPDATE redaction_profile SET is_active = FALSE WHERE profile_id = $1 RETURNING profile_id`, [profileId]);
    if (result.rows.length === 0) return send404(reply, "PROFILE_NOT_FOUND", "Redaction profile not found");
    return { success: true };
  });
  // ---------------------------------------------------------------------------
  // GET /api/v1/reports and GET /api/v1/reports/:id — LLD FR-001 FX-21
  // (API-FR001-002/003, AUTH-FR001-002/003, scope rule SR-LEGACY-UNIT).
  // Exact-unit scoping: the caller's own unit only. No unit is not "all units".
  // PLATFORM_ADMINISTRATOR is platform-wide and grants no data scope: denied.
  // ---------------------------------------------------------------------------
  app.get("/api/v1/reports", {
    schema: {
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          state_id: { type: "string", maxLength: 100 },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    const { roles, unitId } = request.authUser!;
    if (roles.includes("PLATFORM_ADMINISTRATOR")) return sendError(reply, 403, "FORBIDDEN", "Insufficient permissions");
    // FR-008 §9.3: reports scope through their parent forensic_case.unit_id.
    const scope = dataScope(request);
    if (scope.mode === "legacy" && !unitId) return { reports: [], total: 0 };
    const s2 = scopeSlot(scope, "c.unit_id", 2, "c.unit_id = $2::uuid", unitId);
    try {
      const { state_id, limit = 50, offset = 0 } = request.query as { state_id?: string; limit?: number; offset?: number };
      const result = await query(
        `SELECT r.report_id, r.case_id, r.title, r.report_type, r.report_ref, r.state_id, r.version_number,
                r.created_by, r.approved_by, r.published_at, r.created_at,
                COUNT(*) OVER() AS total_count
         FROM report r JOIN forensic_case c ON c.case_id = r.case_id
         WHERE ($1::text IS NULL OR r.state_id = $1) AND ${s2.sql}
         ORDER BY r.created_at DESC, r.report_id DESC
         LIMIT $3 OFFSET $4`,
        [state_id || null, s2.value, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
      return { reports: result.rows.map(({ total_count, ...r }: any) => r), total };
    } catch (err: unknown) {
      request.log.error(err, "Failed to list reports");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.get("/api/v1/reports/:id", {
    schema: {
      params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
    },
  }, async (request, reply) => {
    const { roles, unitId } = request.authUser!;
    if (roles.includes("PLATFORM_ADMINISTRATOR")) return sendError(reply, 403, "FORBIDDEN", "Insufficient permissions");
    const scope = dataScope(request);
    if (scope.mode === "legacy" && !unitId) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
    const s2 = scopeSlot(scope, "c.unit_id", 2, "c.unit_id = $2::uuid", unitId);
    try {
      const { id } = request.params as { id: string };
      const result = await query(
        `SELECT r.report_id, r.case_id, r.title, r.report_type, r.report_ref, r.state_id, r.version_number,
                r.created_by, r.approved_by, r.published_at, r.created_at, r.content_jsonb
         FROM report r JOIN forensic_case c ON c.case_id = r.case_id
         WHERE r.report_id = $1 AND ${s2.sql}`,
        [id, s2.value],
      );
      if (result.rows.length === 0) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
      return { report: result.rows[0] };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get report");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.get("/api/v1/cases/:caseId/reports", {
    schema: {
      params: { type: "object", additionalProperties: false, required: ["caseId"], properties: { caseId: { type: "string", format: "uuid" } } },
      querystring: {
        type: "object",
        additionalProperties: false,
        properties: {
          state_id: { type: "string", maxLength: 100 },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { caseId } = request.params as { caseId: string };
      const { state_id, limit: rawLimit, offset: rawOffset } = request.query as Record<string, string | undefined>;
      const limit = Math.min(Math.max(parseInt(rawLimit || "50", 10) || 50, 1), 200);
      const offset = Math.max(parseInt(rawOffset || "0", 10) || 0, 0);

      const result = await query(
        `SELECT report_id, case_id, title, report_type, report_ref, state_id, version_number,
                created_by, approved_by, published_at, created_at,
                COUNT(*) OVER() AS total_count
         FROM report
         WHERE case_id = $1
           AND ($2::text IS NULL OR state_id = $2)
         ORDER BY created_at DESC
         LIMIT $3 OFFSET $4`,
        [caseId, state_id || null, limit, offset],
      );
      const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count, 10) : 0;
      return { reports: result.rows.map(({ total_count, ...r }: any) => r), total };
    } catch (err: unknown) {
      request.log.error(err, "Failed to list reports");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.post("/api/v1/reports", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["caseId", "title"],
        properties: {
          caseId: { type: "string", format: "uuid" },
          title: { type: "string" },
          templateId: { type: "string" },
          // API-LEG-016: the DRAFTED_DOCUMENT output of a generated draft whose text this report carries
          outputId: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { caseId, title, templateId, outputId } = request.body as { caseId: string; title: string; templateId?: string; outputId?: string };
      const { userId } = request.authUser!;

      const caseCheck = await query(`SELECT 1 FROM forensic_case WHERE case_id = $1`, [caseId]);
      if (caseCheck.rows.length === 0) {
        return send404(reply, "CASE_NOT_FOUND", "Case not found");
      }
      let requester: string | null = null;
      if (outputId) {
        requester = (await query(`SELECT username FROM user_account WHERE user_id = $1`, [userId])).rows[0]?.username ?? null;
        if (!requester) return sendError(reply, 403, "FORBIDDEN", "No local account");
        // only an unbound forensic DRAFTED_DOCUMENT (a generated draft) THE CALLER generated may be carried into a report
        // (security review S-04: another officer's draft is invisible — 404, never adopted)
        const draft = await query(
          `SELECT 1 FROM ai_output WHERE output_id = $1 AND app = 'forensic' AND output_type = 'DRAFTED_DOCUMENT' AND subject_ref IS NULL
              AND requested_by = lower(btrim($2))`,
          [outputId, requester],
        );
        if (draft.rows.length === 0) return send404(reply, "NOT_FOUND", "Generated draft not found");
      }

      const refResult = await query(`SELECT 'EF-RPT-' || EXTRACT(YEAR FROM NOW())::text || '-' || LPAD(nextval('forensic_report_ref_seq')::text, 6, '0') AS ref`);
      const reportRef = refResult.rows[0].ref;
      const client = await getClient();
      let report: Record<string, unknown>;
      let raisedId: string | null = null;
      try {
        await client.query("BEGIN");
        const result = await client.query(
          `INSERT INTO report (case_id, title, template_id, report_ref, created_by) VALUES ($1, $2, $3, $4, $5)
           RETURNING report_id, case_id, title, report_type, template_id, report_ref, state_id, version_number, created_by, created_at`,
          [caseId, title, templateId || null, reportRef, userId],
        );
        report = result.rows[0];
        if (outputId && requester) {
          // FR-012-legacy §5 D-14/F-7: the report-bound DRAFTED_DOCUMENT (requested by the saving officer, sourced from the
          // generated draft) is raised and linked in the same transaction — linking makes the report ai_assisted (one-way).
          raisedId = await raiseReportOutput(client, String(report.report_id), requester, [{ type: "ai_output", outputId }]);
          report.ai_assisted = true;
          report.ai_output_id = raisedId;
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
      if (raisedId && requester) {
        await auditRaise({ outputId: raisedId, outputType: "DRAFTED_DOCUMENT", subjectRef: `report:${report.report_id}`, requestedBy: requester, requestId: String(request.id), actorUserId: userId });
      }
      reply.code(201);
      return { report, ...(raisedId ? { outputId: raisedId } : {}) };
    } catch (err: unknown) {
      request.log.error(err, "Failed to create report");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Export report as PDF/DOCX with optional redaction profile
  app.post("/api/v1/reports/:id/export", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      querystring: { type: "object", additionalProperties: false, properties: {
        format: { type: "string", enum: ["pdf", "docx"], default: "pdf" },
        redactionProfileId: { type: "string", format: "uuid" },
      } },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const qs = request.query as { format?: string; redactionProfileId?: string };
      const format = qs.format || "pdf";

      const result = await query(
        `SELECT report_id, title, report_type, report_ref, content_jsonb, state_id, created_by, created_at FROM report WHERE report_id = $1`,
        [id],
      );
      if (result.rows.length === 0) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
      const report = result.rows[0];
      let template = buildReportTemplate(report);

      // Apply redaction profile if specified
      if (qs.redactionProfileId) {
        const profileResult = await query(
          `SELECT rules FROM redaction_profile WHERE profile_id = $1 AND is_active = TRUE`,
          [qs.redactionProfileId],
        );
        if (profileResult.rows.length > 0) {
          const rules = typeof profileResult.rows[0].rules === "string"
            ? JSON.parse(profileResult.rows[0].rules)
            : profileResult.rows[0].rules;
          template = redactTemplate(template, rules);
        }
      }

      if (format === "docx") {
        const docxGen = createDocxGenerator();
        const buffer = await docxGen.generate(template);
        reply.header("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        reply.header("Content-Disposition", `attachment; filename="report-${id}.docx"`);
        return reply.send(buffer);
      }

      const pdfGen = createPdfGenerator();
      const buffer = await pdfGen.generate(template);
      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `attachment; filename="report-${id}.pdf"`);
      return reply.send(buffer);
    } catch (err: unknown) {
      request.log.error(err, "Failed to export report");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Dedicated PDF endpoint
  app.get("/api/v1/reports/:id/pdf", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const result = await query(
        `SELECT report_id, title, report_type, report_ref, content_jsonb, state_id, created_by, created_at FROM report WHERE report_id = $1`,
        [id],
      );
      if (result.rows.length === 0) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
      const template = buildReportTemplate(result.rows[0]);
      const pdfGen = createPdfGenerator();
      const buffer = await pdfGen.generate(template);
      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", `attachment; filename="report-${id}.pdf"`);
      return reply.send(buffer);
    } catch (err: unknown) {
      request.log.error(err, "Failed to generate PDF");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  // Dedicated DOCX endpoint
  app.get("/api/v1/reports/:id/docx", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const result = await query(
        `SELECT report_id, title, report_type, report_ref, content_jsonb, state_id, created_by, created_at FROM report WHERE report_id = $1`,
        [id],
      );
      if (result.rows.length === 0) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
      const template = buildReportTemplate(result.rows[0]);
      const docxGen = createDocxGenerator();
      const buffer = await docxGen.generate(template);
      reply.header("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      reply.header("Content-Disposition", `attachment; filename="report-${id}.docx"`);
      return reply.send(buffer);
    } catch (err: unknown) {
      request.log.error(err, "Failed to generate DOCX");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.get("/api/v1/reports/:id/transitions", {
    schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const result = await query(`SELECT state_id FROM report WHERE report_id = $1`, [id]);
      if (result.rows.length === 0) return send404(reply, "REPORT_NOT_FOUND", "Report not found");
      return { transitions: getAvailableTransitions("forensic_report", result.rows[0].state_id) };
    } catch (err: unknown) {
      request.log.error(err, "Failed to get report transitions");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });

  app.post("/api/v1/reports/:id/transition", {
    schema: {
      params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: {
        type: "object",
        additionalProperties: false,
        required: ["transitionId"],
        properties: { transitionId: { type: "string", maxLength: 100 }, remarks: { type: "string", maxLength: 2000 }, ...LEGACY_SIGNOFF_PROPERTIES },
        // contract dependentRequired {decision: [basis]} (draft-07 spelling for Fastify's AJV)
        dependencies: { decision: ["basis"], basis: ["decision"] },
      },
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { transitionId, remarks, decision, basis, modifiedPayload } = request.body as {
        transitionId: string; remarks?: string; decision?: Decision; basis?: string; modifiedPayload?: object;
      };
      const { userId, roles } = request.authUser!;

      // Business logic checks use best-effort state read; transition validation is atomic in engine
      const current = (await query(`SELECT state_id, ai_assisted FROM report WHERE report_id = $1`, [id])).rows[0] as
        | { state_id: string; ai_assisted: boolean }
        | undefined;
      const target = getAvailableTransitions("forensic_report", current?.state_id ?? "").find((t) => t.transitionId === transitionId);

      // F-7 (FR-012-legacy §5, API-LEG-012): APPROVE / REJECT of an AI-assisted report is a sign-off — a thin wrapper
      // over signOffAndApply; the registry stamps approved_at/approved_by + swaps the link in ONE statement and runs the
      // transition on the same client. PUBLISH keeps its step-up path below (PC-001) and needs no new sign-off.
      const signoffKind = REPORT_SIGNOFF_TRANSITIONS[transitionId];
      if (current?.ai_assisted === true && signoffKind) {
        if (!decision || !basis) return sendError(reply, 400, "VALIDATION_ERROR", "decision and basis are required to approve or reject an AI-assisted report");
        if ((signoffKind === "reject") !== (decision === "REJECT")) {
          return sendError(reply, 400, "VALIDATION_ERROR", "APPROVE needs decision CONCUR; REJECT needs decision REJECT");
        }
        const outcome = await runLegacySignoff(
          legacyDeps(),
          request,
          `report:${id}`,
          { decision, basis, ...(modifiedPayload !== undefined ? { modifiedPayload } : {}) },
          remarks !== undefined ? { remarks } : {},
        );
        return sendOutcome(reply, outcome);
      }

      // Role guard: only SUPERVISOR / ADMINISTRATOR may publish
      if (target?.toStateId === "PUBLISHED") {
        if (!requireReportPublish(request, reply)) return;

        // FR-11 AC-04: Block publish when findings are unreviewed
        // Fixed: use correct table name `ai_finding` instead of `finding`
        const unreviewedResult = await query(
          `SELECT COUNT(*) AS unreviewed_count FROM ai_finding WHERE case_id = (SELECT case_id FROM report WHERE report_id = $1) AND state_id = 'UNREVIEWED'`,
          [id],
        );
        if (parseInt(unreviewedResult.rows[0].unreviewed_count, 10) > 0) {
          return sendError(reply, 409, "UNREVIEWED_FINDINGS", "Cannot publish report with unreviewed findings");
        }
      }

      // FR-11 AC-03: Record approved_at on APPROVED transition — non-AI reports keep the route, but the stamp and the
      // transition now commit together (FR-012-legacy §5 F-7: one transaction, no stamp without the state change).
      if (target?.toStateId === "APPROVED") {
        const client = await getClient();
        try {
          await client.query("BEGIN");
          await client.query(`UPDATE report SET approved_at = NOW(), approved_by = $1 WHERE report_id = $2`, [userId, id]);
          const approved = await executeTransition(id, "forensic_report", transitionId, userId, "OFFICER", roles, remarks, undefined, client);
          if (!approved.success) {
            await client.query("ROLLBACK");
            if (approved.error === "ENTITY_NOT_FOUND") return send404(reply, "REPORT_NOT_FOUND", "Report not found");
            return sendError(reply, 409, approved.error || "TRANSITION_FAILED", "Report transition failed");
          }
          await client.query("COMMIT");
          return { success: true, newStateId: approved.newStateId };
        } catch (e) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      }

      // FR-015 WP-5: the workflow bridge routes every transition that can reach PUBLISHED (decided from the definition,
      // not from the best-effort state read above) through publishWithStepUp. Other transitions never need a step-up.
      const result = await executeTransition(id, "forensic_report", transitionId, userId, "OFFICER", roles, remarks);
      if (result.error === "MFA_REQUIRED") {
        return sendApiError(reply, 403, "MFA_REQUIRED", "Confirm with your authenticator to publish.", {
          details: { action: REPORT_PUBLISH_STEPUP },
        });
      }
      if (!result.success) {
        if (result.error === "ENTITY_NOT_FOUND") return send404(reply, "REPORT_NOT_FOUND", "Report not found");
        return sendError(reply, 409, result.error || "TRANSITION_FAILED", "Report transition failed");
      }
      return { success: true, newStateId: result.newStateId };
    } catch (err: unknown) {
      request.log.error(err, "Failed to execute report transition");
      return sendError(reply, 500, "INTERNAL_ERROR", "An internal error occurred");
    }
  });
}
