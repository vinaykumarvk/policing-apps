// Who works on an incident. First responders and investigating officers see only what they are assigned to, so somebody has to
// assign them. The choice is among officers who have opened RAISE-112 lately, hold the role and are posted to the area.
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import { ASSIGN_ROLES, type AssignedRole, type RaiseRole } from "./access";
import { writeAudit } from "./audit";
import { inTransaction } from "./db";
import type { Caller } from "./incidents";
import { addUpdate } from "./understanding/store";

const LATELY_DAYS = 30;
const LISTED = 100;
export interface Officer { userId: string; username: string; role: AssignedRole; seenAt: string }
export interface Assigned { userId: string; username: string | null; role: AssignedRole; at: string }

/** Remembers an officer at each visit. Not more than once a minute, so that reloading writes nothing. */
export async function rememberOfficer(pool: Pool, c: Caller, username: string): Promise<void> {
  if (!c.userId || !username || !c.scope.length) return;
  await pool.query(
    `INSERT INTO raise112.officer AS o (user_id, username, roles, scope) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username, roles = EXCLUDED.roles, scope = EXCLUDED.scope, seen_at = clock_timestamp()
      WHERE (o.username, o.roles, o.scope) IS DISTINCT FROM (EXCLUDED.username, EXCLUDED.roles, EXCLUDED.scope) OR o.seen_at < clock_timestamp() - interval '1 minute'`,
    [c.userId, username, c.roles, c.scope],
  );
}

export async function readAssigned(pool: Pool, incidentId: string): Promise<Assigned[]> {
  const r = await pool.query("SELECT a.user_id, a.role_key, a.assigned_at, o.username FROM raise112.incident_assignment a LEFT JOIN raise112.officer o USING (user_id) WHERE a.incident_id = $1 ORDER BY a.role_key, a.assigned_at, a.user_id", [incidentId]);
  return r.rows.map((x) => ({ userId: x.user_id, username: x.username, role: x.role_key, at: x.assigned_at.toISOString() }));
}

/** The roles this officer may put on an incident that is visible to them through `via`. */
export const mayAssign = (via: readonly RaiseRole[]): AssignedRole[] => (Object.keys(ASSIGN_ROLES) as AssignedRole[]).filter((r) => ASSIGN_ROLES[r].some((x) => via.includes(x)));

export async function officersFor(db: Pick<Pool, "query">, areaPath: string, roles: readonly AssignedRole[], userId?: string): Promise<Officer[]> {
  const r = await db.query(
    `SELECT user_id, username, roles, scope, seen_at FROM raise112.officer
      WHERE seen_at > clock_timestamp() - $1 * interval '1 day' AND roles && $2::text[] AND ($3::text IS NULL OR user_id = $3)
        AND EXISTS (SELECT 1 FROM unnest(scope) s WHERE $4 = s OR starts_with($4, s || '.'))
      ORDER BY seen_at DESC LIMIT ${LISTED}`,
    [LATELY_DAYS, roles, userId ?? null, areaPath],
  );
  return r.rows.filter((x) => isWithinScope(areaPath, x.scope)).flatMap((x) => roles.filter((role) => x.roles.includes(role)).map((role) => ({ userId: x.user_id, username: x.username, role, seenAt: x.seen_at.toISOString() })));
}

/** The caller must have checked their right to the incident and to this role. */
export async function assign(pool: Pool, who: Caller, by: RaiseRole, i: { incidentId: string; areaPath: string }, userId: string, role: AssignedRole, on: boolean): Promise<"OK" | "OFFICER_UNKNOWN" | "ASSIGNED" | "NOT_ASSIGNED" | "HAS_TASKS"> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [i.incidentId]);
    let username: string | null = (await c.query("SELECT username FROM raise112.officer WHERE user_id = $1", [userId])).rows[0]?.username ?? null;
    if (on) {
      const [officer] = await officersFor(c, i.areaPath, [role], userId);
      if (!officer) return "OFFICER_UNKNOWN";
      username = officer.username;
      const r = await c.query("INSERT INTO raise112.incident_assignment (incident_id, user_id, role_key, assigned_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [i.incidentId, userId, role, who.userId]);
      if (!r.rowCount) return "ASSIGNED";
    } else if (role === "investigating_officer" && (await c.query("SELECT 1 FROM raise112.investigation_task WHERE incident_id = $1 AND owner_id = $2 AND state = 'ACCEPTED' LIMIT 1", [i.incidentId, userId])).rowCount) {
      return "HAS_TASKS"; // nobody could finish them
    } else if (!(await c.query("DELETE FROM raise112.incident_assignment WHERE incident_id = $1 AND user_id = $2 AND role_key = $3", [i.incidentId, userId, role])).rowCount) return "NOT_ASSIGNED";
    await addUpdate(c, i.incidentId, "ASSIGN", { action: on ? "ADD" : "REMOVE", role, officer: username }, { userId: who.userId, role: by });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: on ? "OFFICER_ASSIGNED" : "OFFICER_REMOVED", entityType: "incident", entityId: i.incidentId, outcome: "ALLOWED", detail: { officer: userId, role } });
    return "OK";
  });
}
