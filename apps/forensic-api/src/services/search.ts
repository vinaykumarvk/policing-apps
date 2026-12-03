import { query } from "../db";
import { unitPathPredicate } from "@puda/api-core";

export interface SearchResult {
  entityType: string;
  entityId: string;
  title: string;
  snippet: string;
  score: number;
}

interface SearchTableDef {
  entityType: string;
  tableName: string;
  idColumn: string;
  titleColumn: string;
  textColumn: string;
  /** SQL for the owning unit of a row (FR-008 hierarchy scope; AM-P07-NL) */
  unitSql: string;
}

// ---------------------------------------------------------------------------
// Basic transliteration lookup (Hindi / Punjabi to English phonetic)
// ---------------------------------------------------------------------------

const TRANSLITERATION_MAP: Record<string, string> = {
  // Hindi
  "पुलिस": "police",
  "अपराध": "crime",
  "गिरफ्तार": "arrest",
  "शिकायत": "complaint",
  "जांच": "investigation",
  "सबूत": "evidence",
  "मामला": "case",
  "फोरेंसिक": "forensic",
  "डिजिटल": "digital",
  "रिपोर्ट": "report",
  "विश्लेषण": "analysis",
  // Punjabi
  "ਪੁਲਿਸ": "police",
  "ਅਪਰਾਧ": "crime",
  "ਗ੍ਰਿਫ਼ਤਾਰ": "arrest",
  "ਸ਼ਿਕਾਇਤ": "complaint",
  "ਜਾਂਚ": "investigation",
  "ਸਬੂਤ": "evidence",
  "ਕੇਸ": "case",
  "ਫੋਰੈਂਸਿਕ": "forensic",
  "ਡਿਜੀਟਲ": "digital",
  "ਰਿਪੋਰਟ": "report",
  "ਵਿਸ਼ਲੇਸ਼ਣ": "analysis",
};

function transliterate(input: string): string {
  let result = input;
  for (const [source, target] of Object.entries(TRANSLITERATION_MAP)) {
    result = result.replace(new RegExp(source, "g"), target);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Search-table definitions (Forensic)
// ---------------------------------------------------------------------------

function getSearchTables(): SearchTableDef[] {
  return [
    {
      entityType: "forensic_case",
      tableName: "forensic_case",
      idColumn: "case_id",
      titleColumn: "title",
      textColumn: "description",
      unitSql: "forensic_case.unit_id",
    },
    {
      entityType: "forensic_finding",
      tableName: "ai_finding",
      idColumn: "finding_id",
      titleColumn: "title",
      textColumn: "description",
      unitSql: "(SELECT fc.unit_id FROM forensic_case fc WHERE fc.case_id = ai_finding.case_id)",
    },
  ];
}

// ---------------------------------------------------------------------------
// Global search across all entity types
// ---------------------------------------------------------------------------

export async function globalSearch(params: {
  q: string;
  fuzzy?: boolean;
  transliterate?: boolean;
  limit?: number;
  offset?: number;
  entityTypes?: string[];
  artifactTypes?: string[];
  riskBands?: string[];
  dateFrom?: string;
  dateTo?: string;
  /**
   * AM-P07-NL (P12): hierarchy scope of an SSO session (posting paths). When set, only rows whose owning unit lies
   * under one of the paths are searched (unmapped units count as the state node 'ap'). Undefined = legacy mode
   * (direct login without paths), unchanged.
   */
  scopePaths?: string[];
}): Promise<{ results: SearchResult[]; total: number }> {
  const { q, fuzzy = false, limit = 20, offset = 0, entityTypes, artifactTypes, riskBands, dateFrom, dateTo } = params;
  let searchTerm = q.trim();

  if (params.transliterate) {
    searchTerm = transliterate(searchTerm);
  }

  const results: SearchResult[] = [];
  const tables = getSearchTables();

  for (const table of tables) {
    if (entityTypes && !entityTypes.includes(table.entityType)) continue;

    let sql: string;
    let queryParams: unknown[];
    const scoped = params.scopePaths ? ` AND ${unitPathPredicate(table.unitSql, 4)}` : "";

    if (fuzzy) {
      // Trigram similarity search
      sql = `SELECT ${table.idColumn} AS entity_id,
                    ${table.titleColumn} AS title,
                    LEFT(${table.textColumn}, 200) AS snippet,
                    similarity(${table.textColumn}, $1) AS score
             FROM ${table.tableName}
             WHERE similarity(${table.textColumn}, $1) > 0.1${scoped}
             ORDER BY score DESC
             LIMIT $2 OFFSET $3`;
      queryParams = params.scopePaths ? [searchTerm, limit, offset, params.scopePaths] : [searchTerm, limit, offset];
    } else {
      // Full-text search with ts_rank, falling back to ILIKE
      sql = `SELECT ${table.idColumn} AS entity_id,
                    ${table.titleColumn} AS title,
                    LEFT(${table.textColumn}, 200) AS snippet,
                    ts_rank(search_vector, plainto_tsquery('english', $1)) AS score
             FROM ${table.tableName}
             WHERE (search_vector @@ plainto_tsquery('english', $1)
                OR ${table.textColumn} ILIKE '%' || $1 || '%')${scoped}
             ORDER BY score DESC
             LIMIT $2 OFFSET $3`;
      queryParams = params.scopePaths ? [searchTerm, limit, offset, params.scopePaths] : [searchTerm, limit, offset];
    }

    try {
      const result = await query(sql, queryParams);
      for (const row of result.rows) {
        results.push({
          entityType: table.entityType,
          entityId: row.entity_id,
          title: row.title || "Untitled",
          snippet: row.snippet || "",
          score: parseFloat(row.score) || 0,
        });
      }
    } catch (err) {
      // Table/column may not exist yet (migration pending) -- skip silently
      console.warn(`Search skipped for ${table.tableName}:`, (err as Error).message);
    }
  }

  // Sort combined results by score descending
  results.sort((a, b) => b.score - a.score);

  return {
    results: results.slice(0, limit),
    total: results.length,
  };
}

/**
 * FR-05: Faceted search — return filter counts for artifact_type, risk_band, date ranges
 */
export async function getSearchFacets(unitId?: string): Promise<Record<string, unknown>> {
  const [artifactTypes, riskBands, dateRanges] = await Promise.all([
    query(
      `SELECT artifact_type AS value, COUNT(*)::int AS count
       FROM artifact
       WHERE artifact_type IS NOT NULL
       GROUP BY artifact_type ORDER BY count DESC`,
    ),
    query(
      `SELECT risk_band AS value, COUNT(*)::int AS count
       FROM risk_score
       WHERE risk_band IS NOT NULL
       GROUP BY risk_band ORDER BY count DESC`,
    ),
    query(
      `SELECT
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS last_7_days,
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS last_30_days,
         COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '90 days')::int AS last_90_days,
         COUNT(*)::int AS all_time
       FROM artifact`,
    ),
  ]);

  return {
    artifact_type: artifactTypes.rows,
    risk_band: riskBands.rows,
    date_range: dateRanges.rows[0] || {},
  };
}
