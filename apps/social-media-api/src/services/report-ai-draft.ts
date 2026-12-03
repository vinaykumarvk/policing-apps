/**
 * S-14 (FR-012-legacy §5 D-14/S-14, API-LEG-013/016/017): LLM report drafts are DRAFTED_DOCUMENT outputs.
 *
 *  - raiseGeneratedDraft: POST /reports/generate raises one output for the generated text (payload contentHash of the
 *    text, no subject yet — the report does not exist), requested_by = the generating officer; returns outputId.
 *  - linkGeneratedDraft: saving that text into report_instance sends outputId. The generated output cannot be linked
 *    itself (its subject_ref is not 'report_instance:<pk>' → AI_GATE_SUBJECT_MISMATCH), so the save raises the report's
 *    own DRAFTED_DOCUMENT (subject 'report_instance:<pk>', contentHash of the STORED content_jsonb, sources = the
 *    generated output) in the save transaction and links it — the trigger sets ai_assisted = true (one-way).
 *    Requested by the saving officer, so another officer signs (AI_SIGNOFF_SELF). With outputId null it re-raises for an
 *    edited AI-assisted draft (§5.1: the signed content must equal the stored content).
 */
import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { raiseOutput, resolveSignoffPrincipal, signoffError } from "@puda/ai-signoff";
import { pool } from "../db";
import { reportNode, reportPayload } from "../ai-signoff-registry";
import { auditRaise, auditRaiseInTx } from "../ai-signoff-audit";

const APP = "social-media" as const;
const MODEL_REF_DEFAULT = "llm:report-generate";

async function requesterOf(req: FastifyRequest): Promise<string> {
  const p = await resolveSignoffPrincipal(pool, req);
  if (!p) throw signoffError("AUTHENTICATION_REQUIRED");
  return p.username;
}

export async function raiseGeneratedDraft(
  req: FastifyRequest,
  o: { caseId: string; reportType: string; markdown: string; title: string; modelRef?: string },
): Promise<string> {
  const requestedBy = await requesterOf(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const u = await client.query(
      `SELECT COALESCE(ou.hierarchy_path::text, 'ap') AS p FROM case_record cr LEFT JOIN organization_unit ou ON ou.unit_id = cr.unit_id WHERE cr.case_id = $1`,
      [o.caseId],
    );
    const { outputId } = await raiseOutput(client, {
      app: APP,
      outputType: "DRAFTED_DOCUMENT",
      subjectRef: null,
      nodePath: u.rows[0]?.p || "ap",
      payload: { contentHash: createHash("sha256").update(o.markdown, "utf8").digest("hex"), title: o.title, reportType: o.reportType },
      sources: [{ type: "case_record", id: o.caseId }],
      modelRef: o.modelRef || MODEL_REF_DEFAULT,
      requestedBy,
    });
    await client.query("COMMIT");
    await auditRaise({ outputId, outputType: "DRAFTED_DOCUMENT", subjectRef: "", requestedBy, requestId: String(req.id), actorUserId: req.authUser?.userId ?? null });
    return outputId;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Inside the caller's save transaction: raise the report's own output and link it. Returns the linked output id. */
export async function linkGeneratedDraft(client: PoolClient, req: FastifyRequest, reportId: string, generatedOutputId: string | null): Promise<string> {
  const requestedBy = await requesterOf(req);
  const sources: unknown[] = [];
  if (generatedOutputId) {
    const g = await client.query(
      `SELECT output_type, subject_ref, status, requested_by FROM ai_output WHERE output_id = $1::uuid`,
      [generatedOutputId],
    );
    const gen = g.rows[0];
    if (!gen || gen.output_type !== "DRAFTED_DOCUMENT" || gen.requested_by !== requestedBy.trim().toLowerCase()) {
      throw signoffError("NOT_FOUND", "Generated draft not found");
    }
    if (gen.subject_ref !== null && gen.subject_ref !== `report_instance:${reportId}`) throw signoffError("AI_GATE_SUBJECT_MISMATCH");
    sources.push({ type: "ai_output", id: generatedOutputId });
  }
  const p = await reportPayload(client, reportId);
  if (!p) throw signoffError("NOT_FOUND");
  const { outputId } = await raiseOutput(client, {
    app: APP,
    outputType: "DRAFTED_DOCUMENT",
    subjectRef: `report_instance:${reportId}`,
    nodePath: await reportNode(client, reportId),
    payload: { ...p.payload, ...(generatedOutputId ? { generatedOutputId } : {}) },
    sources,
    modelRef: MODEL_REF_DEFAULT,
    requestedBy,
  });
  await client.query(`UPDATE report_instance SET ai_output_id = $1::uuid WHERE report_id = $2::uuid`, [outputId, reportId]);
  // security repair P12-R3: in the caller's save transaction — a rolled-back save leaves no AI_OUTPUT_RAISE audit row
  await auditRaiseInTx({ outputId, outputType: "DRAFTED_DOCUMENT", subjectRef: `report_instance:${reportId}`, requestedBy, requestId: String(req.id), actorUserId: req.authUser?.userId ?? null }, client);
  return outputId;
}
