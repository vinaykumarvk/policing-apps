import { randomUUID } from "node:crypto";
import { isWithinScope } from "@policing-platform/authz";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "./db";
import { BANDS, rankOf, type Band } from "./risk/score";
import { AREA_ROLES, ASSIGNED_ROLES, type IncidentData, type RaiseRole } from "./access";

export interface IncidentInput {
  source: string;
  sourceRef: string;
  sourceVersion: number;
  areaPath: string;
  receivedAt: string;
  isDemo?: boolean;
  data: IncidentData;
}

export type SaveOutcome = "CREATED" | "UPDATED" | "IGNORED";

/** The same or an older version changes nothing (AC-01-2). `also` runs in the same transaction, for a new version only. */
export async function saveIncident(pool: Pool, i: IncidentInput, also?: (c: PoolClient, incidentId: string) => Promise<void>): Promise<{ incidentId: string; outcome: SaveOutcome }> {
  return inTransaction(pool, async (client) => {
    const id = randomUUID();
    const r = await client.query<{ incident_id: string }>(
      `INSERT INTO raise112.incident AS t (incident_id, source, source_ref, source_version, area_path, received_at, is_demo, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (source, source_ref) DO UPDATE
         SET source_version = EXCLUDED.source_version, area_path = EXCLUDED.area_path, data = EXCLUDED.data, updated_at = clock_timestamp()
         WHERE t.source_version < EXCLUDED.source_version
       RETURNING incident_id`,
      [id, i.source, i.sourceRef, i.sourceVersion, i.areaPath, i.receivedAt, i.isDemo ?? true, JSON.stringify(i.data)],
    );
    const saved = r.rows[0]?.incident_id;
    if (!saved) {
      const existing = await client.query<{ incident_id: string }>("SELECT incident_id FROM raise112.incident WHERE source = $1 AND source_ref = $2", [i.source, i.sourceRef]);
      return { incidentId: existing.rows[0].incident_id, outcome: "IGNORED" };
    }
    await client.query("INSERT INTO raise112.incident_version (incident_id, source_version, data) VALUES ($1, $2, $3)", [saved, i.sourceVersion, JSON.stringify(i.data)]);
    await also?.(client, saved);
    return { incidentId: saved, outcome: saved === id ? "CREATED" : "UPDATED" };
  });
}

export interface Caller {
  userId: string;
  roles: RaiseRole[];
  scope: string[];
}

export interface VisibleIncident {
  incidentId: string;
  sourceRef: string;
  areaPath: string;
  receivedAt: string;
  updatedAt: string;
  /** any change at all, also of the score or a note */
  changedAt: string;
  isDemo: boolean;
  aiState: string;
  data: IncidentData;
  /** with a filter only: the kind of incident as understood, and the colour in use */
  category: string | null;
  band: Band | null;
  /** the caller's roles that make this incident visible */
  via: RaiseRole[];
}

/** The areas a posting covers, as SQL: the node itself or anything below it, written as a range so that the area index serves ('/' follows '.'). */
const areaSql = (scope: readonly string[], first: number) => scope.map((_, n) => `i.area_path = $${n + first} OR (i.area_path ~>=~ ($${n + first}::text || '.') AND i.area_path ~<~ ($${n + first}::text || '/'))`).join(" OR ");
export interface IncidentFilter { since: Date; area?: string; category?: string; bands?: Band[]; /** true: only those without a score; false: only those with one */ unscored?: boolean }

/** Areas that have incidents, inside the posting of a caller with an area role. */
export async function visibleAreas(pool: Pool, c: Caller): Promise<string[]> {
  if (!c.scope.length || !c.roles.some((r) => AREA_ROLES.includes(r))) return [];
  const r = await pool.query(`SELECT DISTINCT i.area_path FROM raise112.incident i WHERE ${areaSql(c.scope, 1)} ORDER BY 1 LIMIT 2000`, [...c.scope]);
  return r.rows.map((x) => x.area_path as string).filter((x) => isWithinScope(x, c.scope));
}

/** How many of each colour there are in an area, also of those that do not fit in a list. */
export async function countBands(pool: Pool, c: Caller, f: Omit<IncidentFilter, "bands">): Promise<Record<Band | "NONE", number>> {
  const n = { RED: 0, ORANGE: 0, YELLOW: 0, GREEN: 0, NONE: 0 };
  if (!c.scope.length || !c.roles.some((r) => AREA_ROLES.includes(r))) return n;
  const v: unknown[] = [...c.scope, f.since];
  let where = `(${areaSql(c.scope, 1)}) AND i.received_at > $${v.length}`;
  if (f.area) where += ` AND (${areaSql([f.area], v.push(f.area))})`;
  if (f.category) where += ` AND i.category = $${v.push(f.category)}`;
  const r = await pool.query(`SELECT i.risk_rank, count(*)::int AS n FROM raise112.incident i WHERE ${where} GROUP BY 1`, v);
  for (const x of r.rows) n[x.risk_rank ? BANDS[x.risk_rank - 1] : "NONE"] = x.n;
  return n;
}
/** How many in an area have no kind yet: a choice of kind leaves them out. */
export async function countWithoutKind(pool: Pool, c: Caller, f: { since: Date; area?: string }): Promise<number> {
  if (!c.scope.length || !c.roles.some((r) => AREA_ROLES.includes(r))) return 0;
  const v: unknown[] = [...c.scope, f.since];
  let where = `(${areaSql(c.scope, 1)}) AND i.received_at > $${v.length} AND i.category IS NULL`;
  if (f.area) where += ` AND (${areaSql([f.area], v.push(f.area))})`;
  return (await pool.query(`SELECT count(*)::int AS n FROM raise112.incident i WHERE ${where}`, v)).rows[0].n;
}

/**
 * Incidents the caller may open: inside their area, and either through an area role or through an assignment in a role
 * they still hold. `incidentId` narrows it to one, `incidentIds` to some.
 */
export async function visibleIncidents(pool: Pool, c: Caller, o: { incidentId?: string; incidentIds?: readonly string[]; limit?: number; urgentFirst?: boolean; withoutData?: boolean; filter?: IncidentFilter } = {}): Promise<VisibleIncident[]> {
  const area = c.roles.filter((r) => AREA_ROLES.includes(r));
  const assigned = c.roles.filter((r) => ASSIGNED_ROLES.includes(r));
  if (c.scope.length === 0 || (area.length === 0 && assigned.length === 0)) return [];
  const inArea = areaSql(c.scope, 5);
  // a filter only ever narrows what the posting allows
  const f = o.filter;
  const more: unknown[] = [];
  const add = (v: unknown) => `$${4 + c.scope.length + more.push(v)}`;
  const byFilter = !f ? "" : [
    `AND i.received_at > ${add(f.since)}`,
    f.area ? `AND (${areaSql([f.area], 4 + c.scope.length + more.push(f.area))})` : "",
    f.category ? `AND i.category = ${add(f.category)}` : "",
    f.unscored === undefined ? "" : f.unscored ? "AND i.risk_rank = 0" : "AND i.risk_rank > 0",
    f.bands ? `AND i.risk_rank = ANY(${add(f.bands.map(rankOf))}::int[])` : "",
  ].join(" ");
  // the most urgent of the last day, then older ones by date: two reads by index instead of sorting every incident ever taken
  const read = async (when: string, order: string, limit: number) => (await pool.query(
    `SELECT i.incident_id, i.source_ref, i.area_path, i.received_at, i.updated_at, i.changed_at, i.is_demo, ${o.withoutData ? "'{}'::jsonb AS data" : "i.data"}, i.ai_state, a.roles${f ? ", i.risk_rank, i.category" : ""}
       FROM raise112.incident i
       CROSS JOIN LATERAL (SELECT COALESCE(array_agg(role_key), '{}') AS roles FROM raise112.incident_assignment
                            WHERE incident_id = i.incident_id AND user_id = $1 AND role_key = ANY($2::text[])) a
      WHERE (${inArea})
        ${area.length ? "" : "AND i.incident_id IN (SELECT incident_id FROM raise112.incident_assignment WHERE user_id = $1 AND role_key = ANY($2::text[]))"}
        AND ($3::uuid[] IS NULL OR i.incident_id = ANY($3::uuid[]))
        ${when} ${byFilter}
      ORDER BY ${order} i.received_at DESC, i.incident_id LIMIT $4`,
    [c.userId, assigned, o.incidentIds ?? (o.incidentId ? [o.incidentId] : null), limit, ...c.scope, ...more],
  )).rows;
  const limit = o.limit ?? 50;
  let rows;
  if (f) rows = await read("", "i.risk_rank DESC,", limit);
  else if (o.urgentFirst) {
    const line = new Date(Date.now() - 86_400_000).toISOString();
    rows = await read(`AND i.received_at > '${line}'`, "i.risk_rank DESC,", limit);
    if (rows.length < limit) rows.push(...(await read(`AND i.received_at <= '${line}'`, "", limit - rows.length)));
  } else rows = await read("", "", limit);
  // the platform's own scope check on every row as well: a fault in the SQL above must not show another area's incident
  return rows.filter((x) => isWithinScope(x.area_path, c.scope)).map((x) => ({
    incidentId: x.incident_id,
    sourceRef: x.source_ref,
    areaPath: x.area_path,
    receivedAt: x.received_at.toISOString(),
    updatedAt: x.updated_at.toISOString(),
    changedAt: x.changed_at.toISOString(),
    isDemo: x.is_demo,
    aiState: x.ai_state,
    data: x.data,
    category: x.category ?? null,
    band: x.risk_rank ? BANDS[x.risk_rank - 1] : null,
    via: [...area, ...(x.roles as RaiseRole[])],
  }));
}
