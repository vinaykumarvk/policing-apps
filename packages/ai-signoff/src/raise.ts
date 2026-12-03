/**
 * raiseOutput (LLD FR-012 §4.2; SU-AI-SIGNOFF). Runs inside the CALLER's open transaction so dependent rows (FR-014
 * recommendation, FR-010 risk_score.output_id, legacy links) commit atomically with the output. Status, created_at and
 * the requester normalisation are set by trg_ai_output_insert (client values are never trusted).
 */
import type { PoolClient } from "pg";
import { SignoffError, signoffError, toSignoffError } from "./errors";
import type { OutputStatus, RaiseOutputInput } from "./types";
import { APP_IDS } from "./migrations";

const NODE_PATH_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export async function raiseOutput(client: PoolClient, input: RaiseOutputInput): Promise<{ outputId: string; status: OutputStatus }> {
  if (typeof input.requestedBy !== "string" || input.requestedBy.trim() === "") {
    throw signoffError("INTERNAL_ERROR", "raiseOutput: requestedBy is required");
  }
  if (typeof input.nodePath !== "string" || !NODE_PATH_RE.test(input.nodePath)) {
    throw signoffError("INTERNAL_ERROR", "raiseOutput: nodePath is not a lower-case ltree path");
  }
  if (!APP_IDS.includes(input.app)) throw signoffError("INTERNAL_ERROR", "raiseOutput: unknown app");
  const expiresAt = input.expiresAt instanceof Date ? input.expiresAt.toISOString() : input.expiresAt ?? null;
  try {
    const r = await client.query(
      `INSERT INTO ai_output (app, output_type, subject_ref, node_path, payload, explanation, sources, model_ref, requested_by, expires_at)
       VALUES ($1, $2, $3, $4::ltree, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10::timestamptz)
       RETURNING output_id, status`,
      [
        input.app,
        input.outputType,
        input.subjectRef ?? null,
        input.nodePath,
        JSON.stringify(input.payload ?? {}),
        JSON.stringify(input.explanation ?? {}),
        JSON.stringify(input.sources ?? []),
        input.modelRef,
        input.requestedBy,
        expiresAt,
      ],
    );
    return { outputId: r.rows[0].output_id, status: r.rows[0].status };
  } catch (err) {
    if (err instanceof SignoffError) throw err;
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23503" && e.constraint === "ai_output_output_type_fkey") throw signoffError("AI_OUTPUT_TYPE_UNKNOWN");
    throw toSignoffError(err);
  }
}
