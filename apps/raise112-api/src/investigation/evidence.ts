// Evidence that officers add to an incident. The file is kept exactly as it came, with its checksum. What it is, is read from
// its first bytes and not from its name. In the demo it lies in the database; real evidence gets its own store (P13).
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import type { Caller } from "../incidents";
import { addUpdate } from "../understanding/store";
import { holdOpen } from "./ask";

export const MOST_BYTES = 7 * 1024 * 1024;
export const MOST_FILES = 50;
const starts = (b: Buffer, at: number, text: string) => b.subarray(at, at + text.length).toString("latin1") === text;
/** Pictures, sound and QuickTime films begin the same way, but are no MP4. */
const MP4_BRANDS = /^(iso[m2-9]|mp4[12]|avc1|dash|M4V |MSNV|XAVC)$/;
export function mediaTypeOf(b: Buffer): string | null {
  if (starts(b, 0, "\xff\xd8\xff")) return "image/jpeg";
  if (starts(b, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (starts(b, 0, "%PDF-")) return "application/pdf";
  if (starts(b, 4, "ftyp") && MP4_BRANDS.test(b.subarray(8, 12).toString("latin1"))) return "video/mp4";
  return null;
}

export interface EvidenceView { evidenceId: string; taskId: string | null; name: string; mediaType: string; sizeBytes: number; sha256: string; at: string; by: string | null }
export async function readEvidence(pool: Pool, incidentId: string): Promise<EvidenceView[]> {
  const r = await pool.query("SELECT e.evidence_id, e.task_id, e.name, e.media_type, e.size_bytes, e.sha256, e.added_at, o.username FROM raise112.investigation_evidence e LEFT JOIN raise112.officer o USING (user_id) WHERE e.incident_id = $1 ORDER BY e.added_at DESC, e.evidence_id", [incidentId]);
  return r.rows.map((x) => ({ evidenceId: x.evidence_id, taskId: x.task_id, name: x.name, mediaType: x.media_type, sizeBytes: x.size_bytes, sha256: x.sha256, at: x.added_at.toISOString(), by: x.username }));
}

export type EvidenceRefusal = "CLOSED" | "FILE_INVALID" | "FILE_TOO_BIG" | "FILE_TYPE" | "FILE_KNOWN" | "TOO_MANY_FILES" | "TASK_UNKNOWN";
/** The caller must have checked their right to the incident. */
export async function addEvidence(pool: Pool, who: Caller, role: string, incidentId: string, f: { name: string; base64: string; taskId?: string }): Promise<{ evidenceId: string } | EvidenceRefusal> {
  const content = Buffer.from(f.base64, "base64");
  if (!content.length || content.toString("base64") !== f.base64) return "FILE_INVALID"; // cut off or changed on the way
  if (content.length > MOST_BYTES) return "FILE_TOO_BIG";
  const mediaType = mediaTypeOf(content);
  if (!mediaType) return "FILE_TYPE";
  const sha256 = createHash("sha256").update(content).digest("hex");
  return inTransaction(pool, async (c) => {
    if (!(await holdOpen(c, incidentId))) return "CLOSED";
    if (f.taskId && !(await c.query("SELECT 1 FROM raise112.investigation_task WHERE task_id = $1 AND incident_id = $2", [f.taskId, incidentId])).rowCount) return "TASK_UNKNOWN";
    if (Number((await c.query("SELECT count(*) AS n FROM raise112.investigation_evidence WHERE incident_id = $1", [incidentId])).rows[0].n) >= MOST_FILES) return "TOO_MANY_FILES";
    const r = await c.query("INSERT INTO raise112.investigation_evidence (incident_id, task_id, name, media_type, size_bytes, sha256, content, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING evidence_id", [incidentId, f.taskId ?? null, f.name, mediaType, content.length, sha256, content, who.userId]);
    if (!r.rowCount) return "FILE_KNOWN";
    const { evidence_id: evidenceId } = r.rows[0];
    await addUpdate(c, incidentId, "EVIDENCE", { evidenceId, taskId: f.taskId ?? null, mediaType }, { userId: who.userId, role });
    // no file name: it can hold a person's name
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "EVIDENCE_ADDED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { evidence: evidenceId, task: f.taskId ?? null, media_type: mediaType, bytes: content.length, sha256 } });
    return { evidenceId };
  });
}

/** On record before anything is handed out. */
export async function openEvidence(pool: Pool, who: Caller, incidentId: string, evidenceId: string): Promise<{ mediaType: string; content: Buffer } | null> {
  const x = (await pool.query("SELECT media_type, content FROM raise112.investigation_evidence WHERE evidence_id = $1 AND incident_id = $2", [evidenceId, incidentId])).rows[0];
  await writeAudit(pool, { actorId: who.userId, roles: who.roles, action: "EVIDENCE_OPENED", entityType: "incident", entityId: incidentId, outcome: x ? "ALLOWED" : "DENIED", detail: { evidence: evidenceId } });
  return x ? { mediaType: x.media_type, content: x.content } : null;
}
