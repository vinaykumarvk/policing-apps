// Read queries (ADR-006 D-P5-4). Every query filters in SQL with the token's scope paths (scopePredicate): a row outside
// the scope is never counted or returned, and a case outside the scope is indistinguishable from an absent one.
import type { Queryable } from "@puda/api-core";
import { scopePredicate } from "./scope";

export const CASE360_VERSION = "platform.case360.v2";

export interface Case360 {
  case360_version: typeof CASE360_VERSION;
  case: {
    case_id: string;
    fir_id: number;
    fir_reg_num: string | null;
    ps_cd: string;
    last_change_type: string;
    record_version: number;
    updated_at: string;
  };
  findings: Array<{ finding_id: string; finding_type: string; severity: string; state: string; case_number: string | null; dopams_case_ref: string | null }>;
  persons: Array<{
    source_ref: { service: string; record_id: string };
    status: string;
    entity_id: string | null;
    open_candidates: number;
    other_records: Array<{ service: string; record_id: string }>;
  }>;
  degraded: string[];
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** Case360 v2 of `caseId` within `scope`, or null (absent or out of scope). */
export async function readCase360(db: Queryable, caseId: string, scope: readonly string[]): Promise<Case360 | null> {
  if (scope.length === 0) return null;
  const c = await db.query<{
    case_id: string;
    fir_id: string;
    fir_reg_num: string | null;
    ps_cd: string;
    last_change_type: string;
    record_version: number;
    updated_at: Date;
  }>(
    `SELECT case_id, fir_id, fir_reg_num, ps_cd, last_change_type, record_version, updated_at
       FROM read_side.case_view WHERE case_id = $1 AND ${scopePredicate("scope_paths", 2)}`,
    [caseId, scope],
  );
  const row = c.rows[0];
  if (!row) return null;

  const findings = await db.query<Case360["findings"][number]>(
    `SELECT finding_id, finding_type, severity, state, case_number, dopams_case_ref
       FROM read_side.finding_view WHERE case_id = $1 AND ${scopePredicate("scope_paths", 2)}
      ORDER BY finding_id`,
    [caseId, scope],
  );

  const persons = await db.query<{ service: string; record_id: string; status: string; entity_id: string | null; open_candidates: number }>(
    `SELECT pr.service, pr.record_id, pr.status, ent.entity_id::text AS entity_id,
            COALESCE((SELECT count(*)::int FROM read_side.entity_link l
                       WHERE l.status = 'active' AND (l.from_entity_id = ent.entity_id OR l.to_entity_id = ent.entity_id)), 0) AS open_candidates
       FROM read_side.person_case pc
       JOIN read_side.person_record pr ON pr.source_key = pc.source_key
       LEFT JOIN LATERAL (
         SELECT e.entity_id FROM read_side.entity_member m JOIN read_side.entity_view e ON e.entity_id = m.entity_id
          WHERE m.service = pr.service AND m.record_id = pr.record_id AND e.merged_into IS NULL
          ORDER BY e.updated_at DESC, e.entity_id LIMIT 1
       ) ent ON true
      WHERE pc.case_id = $1 AND ${scopePredicate("pr.scope_paths", 2)}
      ORDER BY pr.service, pr.record_id`,
    [caseId, scope],
  );

  const out: Case360["persons"] = [];
  for (const p of persons.rows) {
    let others: Array<{ service: string; record_id: string }> = [];
    if (p.entity_id) {
      // The other members of the person's confirmed entity that the reader may see: a member's own record paths when
      // the read side has observed it, else the entity's paths.
      const r = await db.query<{ service: string; record_id: string }>(
        `SELECT m.service, m.record_id
           FROM read_side.entity_member m
           JOIN read_side.entity_view e ON e.entity_id = m.entity_id
           LEFT JOIN read_side.person_record pr ON pr.service = m.service AND pr.record_id = m.record_id
          WHERE m.entity_id = $1 AND NOT (m.service = $2 AND m.record_id = $3)
            AND ${scopePredicate("COALESCE(pr.scope_paths, e.scope_paths)", 4)}
          ORDER BY m.service, m.record_id`,
        [p.entity_id, p.service, p.record_id, scope],
      );
      others = r.rows.map((x) => ({ service: x.service, record_id: x.record_id }));
    }
    out.push({
      source_ref: { service: p.service, record_id: p.record_id },
      status: p.status,
      entity_id: p.entity_id,
      open_candidates: Number(p.open_candidates),
      other_records: others,
    });
  }

  return {
    case360_version: CASE360_VERSION,
    case: {
      case_id: row.case_id,
      fir_id: Number(row.fir_id),
      fir_reg_num: row.fir_reg_num,
      ps_cd: row.ps_cd,
      last_change_type: row.last_change_type,
      record_version: Number(row.record_version),
      updated_at: iso(row.updated_at),
    },
    findings: findings.rows.map((f) => ({
      finding_id: f.finding_id,
      finding_type: f.finding_type,
      severity: f.severity,
      state: f.state,
      case_number: f.case_number,
      dopams_case_ref: f.dopams_case_ref,
    })),
    persons: out,
    degraded: [],
  };
}

// ---------------------------------------------------------------- search
export type SearchKind = "fir" | "finding" | "entity";
export const SEARCH_KINDS: readonly SearchKind[] = ["fir", "finding", "entity"];

export interface SearchResult {
  kind: SearchKind;
  id: string;
  title: string;
  case_id?: string;
  entity_id?: string;
  score: number;
}

/**
 * Case-insensitive substring search over search_document.search_text, scope-filtered in SQL. Score: 1 for an exact
 * term, 0.8 for a term prefix, 0.5 for any other substring; ties by recency.
 */
export async function search(db: Queryable, q: { text: string; kind: SearchKind | null; limit: number }, scope: readonly string[]): Promise<SearchResult[]> {
  if (scope.length === 0) return [];
  const needle = q.text.trim().toLowerCase();
  const r = await db.query<{ kind: SearchKind; doc_id: string; title: string; case_id: string | null; entity_id: string | null; score: string }>(
    `SELECT kind, doc_id, title, case_id, entity_id::text AS entity_id,
            CASE WHEN $1 = ANY (terms) THEN 1.0
                 WHEN EXISTS (SELECT 1 FROM unnest(terms) AS t WHERE left(t, length($1)) = $1) THEN 0.8
                 ELSE 0.5 END AS score
       FROM read_side.search_document
      WHERE strpos(search_text, $1) > 0
        AND ($2::text IS NULL OR kind = $2)
        AND ${scopePredicate("scope_paths", 3)}
      ORDER BY score DESC, updated_at DESC, kind, doc_id
      LIMIT $4`,
    [needle, q.kind, scope, q.limit],
  );
  return r.rows.map((x) => ({
    kind: x.kind,
    id: x.doc_id,
    title: x.title,
    ...(x.case_id ? { case_id: x.case_id } : {}),
    ...(x.entity_id ? { entity_id: x.entity_id } : {}),
    score: Number(x.score),
  }));
}
