// How long unit suggestions and vehicle sightings are kept. The database function decides what may go; this asks it to, and
// lets the department change the periods.
import type { Pool } from "pg";
import { writeAudit } from "./audit";
import { inTransaction } from "./db";
import type { Caller } from "./incidents";

export const LEAST_DAYS = 7;
export const MOST_DAYS = 3650;
const LOCK = 7_112_007;
const BATCH = 500;
export interface Periods { adviceDays: number; sightingDays: number }

export async function retentionHistory(pool: Pool): Promise<(Periods & { version: number; reason: string; by: string; at: string })[]> {
  const r = await pool.query("SELECT * FROM raise112.retention_version ORDER BY version DESC LIMIT 50");
  return r.rows.map((x) => ({ version: x.version, adviceDays: x.advice_days, sightingDays: x.sighting_days, reason: x.reason, by: x.created_by, at: x.created_at.toISOString() }));
}

export async function saveRetention(pool: Pool, who: Caller, basedOn: number, p: Periods, reason: string): Promise<{ version: number } | "STALE"> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1)", [LOCK]);
    const old = (await c.query("SELECT version, advice_days, sighting_days FROM raise112.retention_version ORDER BY version DESC LIMIT 1")).rows[0];
    if (old.version !== basedOn) return "STALE";
    const version = old.version + 1;
    await c.query("INSERT INTO raise112.retention_version (version, advice_days, sighting_days, reason, created_by) VALUES ($1, $2, $3, $4, $5)", [version, p.adviceDays, p.sightingDays, reason, who.userId]);
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "RETENTION_SET", entityType: "retention", entityId: String(version), outcome: "ALLOWED", detail: { before: { adviceDays: old.advice_days, sightingDays: old.sighting_days }, after: p } });
    return { version };
  });
}

/** One round; the number of records deleted. What was deleted, and from which incidents, is on record. */
export async function applyRetention(pool: Pool, batch = BATCH): Promise<number> {
  return inTransaction(pool, async (c) => {
    const r = (await c.query("SELECT advices, sightings, incidents FROM raise112.apply_retention($1)", [batch])).rows[0];
    const n = r.advices + r.sightings;
    if (n) await writeAudit(c, { actorId: "system", roles: [], action: "RETENTION_APPLIED", entityType: "retention", outcome: "ALLOWED", detail: { suggestions: r.advices, sightings: r.sightings, incidents: r.incidents } });
    return n;
  });
}
