import type { Pool, PoolClient } from "pg";

const NOT_CLOSED = "NOT EXISTS (SELECT 1 FROM raise112.incident_feedback f WHERE f.incident_id = $1)";
/** Asks for a pack, inside the transaction that made it necessary and that holds the incident. by null: the incident has become Red. False: one is being made, was made by itself already, or the incident is closed. */
export async function askForPack(c: Pool | PoolClient, incidentId: string, by: string | null): Promise<boolean> {
  return !!(await c.query(`INSERT INTO raise112.investigation_pack (incident_id, asked_by) SELECT $1, $2 WHERE ${NOT_CLOSED} ON CONFLICT DO NOTHING`, [incidentId, by])).rowCount;
}

/**
 * Takes the incident for this transaction. False when it is closed: then nothing of the investigation may change. Always the
 * first step: whatever turns an incident Red holds it too, and two that wait for each other would both fail.
 */
export async function holdOpen(c: PoolClient, incidentId: string): Promise<boolean> {
  await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [incidentId]);
  return !!(await c.query(`SELECT 1 WHERE ${NOT_CLOSED}`, [incidentId])).rowCount; // a query of its own: it sees what was saved while this one waited
}
