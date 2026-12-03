import { query } from "../db";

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

type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** AUTO mappings for an entity; `db` = the caller's transaction client (F-5 raises + links in the same transaction). */
export async function autoMapEntity(entityType: string, entityId: string, text: string, db: Db = { query }): Promise<DbRow[]> {
  const suggestions = await suggestStatutes(text);
  const mappings: DbRow[] = [];

  for (const suggestion of suggestions) {
    // Check if mapping already exists
    const existing = await db.query(
      `SELECT 1 FROM legal_mapping WHERE entity_type = $1 AND entity_id = $2 AND statute_id = $3`,
      [entityType, entityId, suggestion.statuteId]
    );

    if (existing.rows.length === 0) {
      const result = await db.query(
        `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence)
         VALUES ($1, $2, $3, 'AUTO', $4) RETURNING *`,
        [entityType, entityId, suggestion.statuteId, suggestion.confidence]
      );
      mappings.push({ ...result.rows[0], act_name: suggestion.actName, section: suggestion.section });
    }
  }

  return mappings;
}

export async function getMappings(entityType: string, entityId: string): Promise<DbRow[]> {
  const result = await query(
    `SELECT lm.*, sl.act_name, sl.section, sl.description, sl.penalty_summary, o.status AS ai_output_status
     FROM legal_mapping lm JOIN statute_library sl ON sl.statute_id = lm.statute_id
     LEFT JOIN ai_output o ON o.output_id = lm.ai_output_id
     WHERE lm.entity_type = $1 AND lm.entity_id = $2
     ORDER BY lm.confidence DESC`,
    [entityType, entityId]
  );
  return result.rows;
}

// confirmMapping was removed in P12 (FR-012-legacy §5 F-1): confirming is a sign-off — PATCH /legal/mappings/:id/confirm
// is a thin wrapper over signOffAndApply and the registry (ai-signoff-registry.ts) writes the confirmed state.

export async function addManualMapping(entityType: string, entityId: string, statuteId: string, userId: string): Promise<DbRow> {
  const result = await query(
    `INSERT INTO legal_mapping (entity_type, entity_id, statute_id, mapping_source, confidence, confirmed, confirmed_by, confirmed_at)
     VALUES ($1, $2, $3, 'MANUAL', 100, true, $4, now()) RETURNING *`,
    [entityType, entityId, statuteId, userId]
  );
  return result.rows[0];
}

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
