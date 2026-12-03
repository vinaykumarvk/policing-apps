/**
 * S-10 (FR-012-legacy §5 D-10/D-11/S-10, API-LEG-006): every AUTO / RULE_ENGINE legal_mapping row is AI-originated —
 * its INSERT, the LEGAL_SECTION_SUGGESTION output (payload §5.1, requested_by system:social-media:legal-mapper) and the
 * link run in ONE transaction (pattern A).
 */
import { pool } from "../db";
import { raiseLegalSuggestion } from "../ai-signoff-registry";
import { lockLegalMappingKey } from "./legal-manual-mapping";

export const LEGAL_MAPPER_REQUESTER = "system:social-media:legal-mapper";

/** INSERT … RETURNING * of an AI mapping + raise + link; returns the row (with ai_output_id). */
export async function insertAiLegalMapping(insertSql: string, params: unknown[]): Promise<Record<string, unknown>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // security repair P12-R2: serialise with the guarded manual add on (entity_type, entity_id, statute_id) = $1..$3
    await lockLegalMappingKey(client, String(params[0]), String(params[1]), String(params[2]));
    const ins = await client.query(insertSql, params);
    const row = ins.rows[0] as Record<string, unknown>;
    const outputId = await raiseLegalSuggestion(client, row.mapping_id as string, LEGAL_MAPPER_REQUESTER);
    await client.query("COMMIT");
    return { ...row, ai_output_id: outputId };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
