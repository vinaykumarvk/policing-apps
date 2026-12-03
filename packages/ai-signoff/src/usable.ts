/**
 * assertUsable / usablePayload (LLD FR-012 §4.5, D-7; AMB-18; SM-AI-OUTPUT usable_payload). Every downstream consumer
 * of an AI output reads through these: a MODIFY sign-off yields ONLY the modified payload, REJECT / pending / expired
 * yield nothing.
 */
import type { PoolClient } from "pg";
import { signoffError } from "./errors";
import { isUuid } from "./query";

export async function assertUsable(client: PoolClient, outputId: string, allowedTypes?: readonly string[]): Promise<void> {
  if (!isUuid(outputId)) throw signoffError("AI_GATE_TYPE_MISMATCH");
  const r = await client.query("SELECT output_type, ai_output_is_usable(output_id) AS usable FROM ai_output WHERE output_id = $1::uuid", [outputId]);
  const row = r.rows[0];
  if (!row || (allowedTypes && !allowedTypes.includes(row.output_type))) throw signoffError("AI_GATE_TYPE_MISMATCH");
  if (!row.usable) throw signoffError("AI_GATE_SIGNOFF_REQUIRED");
}

export async function usablePayload(client: PoolClient, outputId: string): Promise<{ outputType: string; payload: object }> {
  if (!isUuid(outputId)) throw signoffError("AI_GATE_SIGNOFF_REQUIRED");
  const r = await client.query(
    `SELECT o.output_type, o.status, o.payload, s.decision, s.modified_payload
       FROM ai_output o LEFT JOIN ai_signoff s USING (output_id) WHERE o.output_id = $1::uuid`,
    [outputId],
  );
  const row = r.rows[0];
  if (row) {
    if (row.status === "INFORMATIONAL" || (row.status === "SIGNED_CONCUR" && row.decision === "CONCUR")) {
      return { outputType: row.output_type, payload: row.payload };
    }
    if (row.status === "SIGNED_MODIFIED" && row.decision === "MODIFY" && row.modified_payload) {
      return { outputType: row.output_type, payload: row.modified_payload };
    }
  }
  throw signoffError("AI_GATE_SIGNOFF_REQUIRED");
}
