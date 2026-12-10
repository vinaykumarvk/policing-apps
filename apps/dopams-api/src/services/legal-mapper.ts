import { raiseAndLink } from "@puda/ai-signoff";
import { getClient, query } from "../db";
import { entityNodePath, legalSuggestionPayload } from "../ai-signoff-handlers";
import { legalEntityType, lockLegalMappingKey } from "./legal-manual-mapping";

/** Every stored alias of a legal-mapping entity type (rows written before P12-R2 may carry any of them). */
export function legalEntityAliases(entityType: string): string[] {
  const et = legalEntityType(entityType);
  return et ? [...et.aliases] : [String(entityType).trim().toLowerCase()];
}

/** requested_by of system-raised legal suggestions (FR-012-legacy §4.4). */
export const LEGAL_MAPPER_REQUESTER = "system:dopams:legal-mapper";

/**
 * D-10 / D-11 (FR-012-legacy §5, pattern A): INSERT one AI-originated legal_mapping (AUTO / RULE_ENGINE), raise its
 * LEGAL_SECTION_SUGGESTION (payload §5.1) and link it — one transaction.
 */
export async function insertAiMappingWithOutput(insertSql: string, params: unknown[], modelRef: string): Promise<DbRow> {
  const client = await getClient();
  try {
    await client.query("BEGIN");
    // security repair P12-R2: serialise with the guarded manual add on (entity_type, entity_id, statute_id) = $1..$3
    await lockLegalMappingKey(client, String(params[0]), String(params[1]), String(params[2]));
    const ins = await client.query(insertSql, params);
    const row = ins.rows[0];
    const full = await client.query(
      `SELECT lm.*, sl.act_name, sl.section FROM legal_mapping lm LEFT JOIN statute_library sl ON sl.statute_id = lm.statute_id
        WHERE lm.mapping_id = $1`,
      [row.mapping_id],
    );
    const outputId = await raiseAndLink(client, {
      app: "dopams",
      outputType: "LEGAL_SECTION_SUGGESTION",
      table: "legal_mapping",
      pkColumn: "mapping_id",
      pk: row.mapping_id,
      nodePath: await entityNodePath(client, row.entity_type, row.entity_id),
      payload: legalSuggestionPayload(full.rows[0]),
      modelRef,
      requestedBy: LEGAL_MAPPER_REQUESTER,
    });
    await client.query("COMMIT");
    return { ...row, ai_output_id: outputId };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

type DbRow = Record<string, unknown>;

interface MappingSuggestion {
  statuteId: string;
  actName: string;
  section: string;
  description: string;
  confidence: number;
  matchedKeywords: string[];
}

export async function suggestStatutes(text: string): Promise<MappingSuggestion[]> {
  const lowerText = (text || "").toLowerCase();

  // Get all active statutes
  const statutes = await query(`SELECT * FROM statute_library WHERE is_active = true`);

  const suggestions: MappingSuggestion[] = [];

  for (const statute of statutes.rows) {
    const keywords: string[] = statute.keywords || [];
    const matchedKeywords = keywords.filter(kw => lowerText.includes(kw.toLowerCase()));

    if (matchedKeywords.length > 0) {
      const confidence = Math.min(100, (matchedKeywords.length / Math.max(keywords.length, 1)) * 100);
      suggestions.push({
        statuteId: statute.statute_id,
        actName: statute.act_name,
        section: statute.section,
        description: statute.description,
        confidence: Math.round(confidence * 100) / 100,
        matchedKeywords,
      });
    }
  }

  // Sort by confidence descending
  suggestions.sort((a, b) => b.confidence - a.confidence);
  return suggestions;
}

export async function autoMapEntity(entityType: string, entityId: string, text: string): Promise<DbRow[]> {
  const suggestions = await suggestStatutes(text);
  const mappings: DbRow[] = [];

  for (const suggestion of suggestions) {
    // Check if mapping already exists
    const existing = await query(
      `SELECT 1 FROM legal_mapping WHERE lower(btrim(entity_type)) = ANY($1::text[]) AND entity_id = $2 AND statute_id = $3`,
      [legalEntityAliases(entityType), entityId, suggestion.statuteId]
    );

    if (existing.rows.length === 0) {
      const row = await insertAiMappingWithOutput(
        `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence)
         VALUES ($1, $2, $3, 'AUTO', $4) RETURNING *`,
        [entityType, entityId, suggestion.statuteId, suggestion.confidence],
        "keyword-legal-mapper",
      );
      mappings.push({ ...row, act_name: suggestion.actName, section: suggestion.section });
    }
  }

  return mappings;
}

export async function getMappings(entityType: string, entityId: string): Promise<DbRow[]> {
  const result = await query(
    `SELECT lm.*, sl.act_name, sl.section, sl.description, sl.penalty_summary, o.status AS ai_output_status
     FROM legal_mapping lm JOIN statute_library sl ON sl.statute_id = lm.statute_id
     LEFT JOIN ai_output o ON o.output_id = lm.ai_output_id
     WHERE lower(btrim(lm.entity_type)) = ANY($1::text[]) AND lm.entity_id = $2
     ORDER BY lm.confidence DESC`,
    [legalEntityAliases(entityType), entityId]
  );
  return result.rows;
}

// confirmMapping (D-7) removed: confirming an AI mapping is a sign-off — PATCH /legal/mappings/:id/confirm is a thin
// wrapper over signOffAndApply() and the registry's legal_mapping handler writes the confirmed state (FR-012-legacy §5).

// addManualMapping was replaced by services/legal-manual-mapping.ts addManualMappingGuarded (security repair P12-R2).

export async function getPendingMappings(limit: number, offset: number): Promise<{ rows: DbRow[]; total: number }> {
  const result = await query(
    `SELECT lm.*, sl.act_name, sl.section, sl.description, sl.penalty_summary,
            COUNT(*) OVER() AS total_count
     FROM legal_mapping lm
     JOIN statute_library sl ON sl.statute_id = lm.statute_id
     WHERE lm.confirmed = false AND COALESCE(lm.reviewer_status, 'PENDING') = 'PENDING'
     ORDER BY lm.created_at DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  const total = result.rows.length > 0 ? parseInt(result.rows[0].total_count as string, 10) : 0;
  return { rows: result.rows.map(({ total_count, ...r }: any) => r), total };
}

// reviewMapping (D-8) removed: the review decision is a sign-off (registry legal_mapping handler; reviewer_status,
// rationale_text). The former review_status / review_reason columns never existed (FR-012-legacy §2.1 D-8).

export async function getStatutes(searchTerm?: string): Promise<DbRow[]> {
  if (searchTerm) {
    const result = await query(
      `SELECT * FROM statute_library WHERE is_active = true
       AND (act_name ILIKE '%' || $1 || '%' OR section ILIKE '%' || $1 || '%' OR description ILIKE '%' || $1 || '%')
       ORDER BY act_name, section`,
      [searchTerm]
    );
    return result.rows;
  }
  const result = await query(`SELECT * FROM statute_library WHERE is_active = true ORDER BY act_name, section`);
  return result.rows;
}
