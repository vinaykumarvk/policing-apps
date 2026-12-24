import { randomUUID } from "node:crypto";
import { isWithinScope } from "@policing-platform/authz";
import type { Pool, PoolClient } from "pg";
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
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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
    if (saved) {
      await client.query("INSERT INTO raise112.incident_version (incident_id, source_version, data) VALUES ($1, $2, $3)", [saved, i.sourceVersion, JSON.stringify(i.data)]);
      await also?.(client, saved);
      await client.query("COMMIT");
      return { incidentId: saved, outcome: saved === id ? "CREATED" : "UPDATED" };
    }
    const existing = await client.query<{ incident_id: string }>("SELECT incident_id FROM raise112.incident WHERE source = $1 AND source_ref = $2", [i.source, i.sourceRef]);
    await client.query("COMMIT");
    return { incidentId: existing.rows[0].incident_id, outcome: "IGNORED" };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export interface Caller {
  userId: string;
  roles: RaiseRole[];
  scope: string[];
}

export interface VisibleIncident {
  incidentId: string;
  areaPath: string;
  receivedAt: string;
  updatedAt: string;
  isDemo: boolean;
  aiState: string;
  data: IncidentData;
  /** the caller's roles that make this incident visible */
  via: RaiseRole[];
}

/**
 * Incidents the caller may open: inside their area, and either through an area role or through an assignment in a role
 * they still hold. `incidentId` narrows it to one.
 */
export async function visibleIncidents(pool: Pool, c: Caller, o: { incidentId?: string; limit?: number } = {}): Promise<VisibleIncident[]> {
  const area = c.roles.filter((r) => AREA_ROLES.includes(r));
  const assigned = c.roles.filter((r) => ASSIGNED_ROLES.includes(r));
  if (c.scope.length === 0 || (area.length === 0 && assigned.length === 0)) return [];
  const r = await pool.query(
    `SELECT i.incident_id, i.area_path, i.received_at, i.updated_at, i.is_demo, i.data, i.ai_state, a.roles
       FROM raise112.incident i
       CROSS JOIN LATERAL (SELECT COALESCE(array_agg(role_key), '{}') AS roles FROM raise112.incident_assignment
                            WHERE incident_id = i.incident_id AND user_id = $1 AND role_key = ANY($2::text[])) a
      WHERE EXISTS (SELECT 1 FROM unnest($3::text[]) s WHERE i.area_path = s OR starts_with(i.area_path, s || '.'))
        AND ($4 OR cardinality(a.roles) > 0)
        AND ($5::uuid IS NULL OR i.incident_id = $5::uuid)
      ORDER BY i.received_at DESC, i.incident_id LIMIT $6`,
    [c.userId, assigned, c.scope, area.length > 0, o.incidentId ?? null, o.limit ?? 50],
  );
  // the platform's own scope check on every row as well: a fault in the SQL above must not show another area's incident
  return r.rows.filter((x) => isWithinScope(x.area_path, c.scope)).map((x) => ({
    incidentId: x.incident_id,
    areaPath: x.area_path,
    receivedAt: x.received_at.toISOString(),
    updatedAt: x.updated_at.toISOString(),
    isDemo: x.is_demo,
    aiState: x.ai_state,
    data: x.data,
    via: [...area, ...(x.roles as RaiseRole[])],
  }));
}
