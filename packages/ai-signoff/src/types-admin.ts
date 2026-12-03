/**
 * Output-type admin (LLD FR-012 §4.7, §7; AC-012-4; SM-AI-OUTPUT-TYPE T-OT-01/02). The database decides: protected types
 * are refused by trg_ai_output_type_guard (AI_OUTPUT_TYPE_PROTECTED), flag combinations by the CHECKs
 * (AI_OUTPUT_TYPE_FLAGS_INVALID); trg_ai_output_type_audit writes ai_output_type_audit with app_user_id = the GUC.
 */
import type { PoolClient } from "pg";
import { signoffError, toSignoffError } from "./errors";
import type { AiOutputType } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowToType(r: any): AiOutputType {
  return {
    outputType: r.output_type,
    adverseCapable: r.adverse_capable,
    informational: r.informational,
    isProtected: r.is_protected,
    requiresExpiry: r.requires_expiry,
    minRankLevel: Number(r.min_rank_level),
  };
}

const COLS = "output_type, adverse_capable, informational, is_protected, requires_expiry, min_rank_level";

export async function listTypes(client: Pick<PoolClient, "query">): Promise<AiOutputType[]> {
  const r = await client.query(`SELECT ${COLS} FROM ai_output_type ORDER BY output_type`);
  return r.rows.map(rowToType);
}

export async function updateType(
  client: PoolClient,
  actor: { userId: string },
  outputType: string,
  patch: { informational?: boolean; adverseCapable?: boolean; minRankLevel?: number },
): Promise<{ before: AiOutputType; after: AiOutputType }> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.user_id', $1, true)", [actor.userId]);
    const b = await client.query(`SELECT ${COLS} FROM ai_output_type WHERE output_type = $1 FOR UPDATE`, [outputType]);
    if (!b.rows[0]) throw signoffError("AI_OUTPUT_TYPE_UNKNOWN");
    const a = await client.query(
      `UPDATE ai_output_type
          SET informational   = COALESCE($2::boolean, informational),
              adverse_capable = COALESCE($3::boolean, adverse_capable),
              min_rank_level  = COALESCE($4::smallint, min_rank_level)
        WHERE output_type = $1
        RETURNING ${COLS}`,
      [outputType, patch.informational ?? null, patch.adverseCapable ?? null, patch.minRankLevel ?? null],
    );
    await client.query("COMMIT");
    return { before: rowToType(b.rows[0]), after: rowToType(a.rows[0]) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw toSignoffError(err);
  }
}
