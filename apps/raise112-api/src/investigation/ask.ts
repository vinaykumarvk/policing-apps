import type { Pool, PoolClient } from "pg";

/** Asks for a pack, inside the transaction that made it necessary. by null: the incident has become Red. False: one is being made, or was made by itself already. */
export async function askForPack(c: Pool | PoolClient, incidentId: string, by: string | null): Promise<boolean> {
  return !!(await c.query("INSERT INTO raise112.investigation_pack (incident_id, asked_by) VALUES ($1, $2) ON CONFLICT DO NOTHING", [incidentId, by])).rowCount;
}
