// Closing an incident asks the seven questions of the technical document (section 27). The answers are kept with the version
// of the score rules that was in use. Nothing here or elsewhere changes a rule because of them (AC-FB-1).
import type { Pool } from "pg";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import type { Caller } from "../incidents";
import { addUpdate } from "../understanding/store";

export const QUESTIONS = ["classification", "score", "leads", "cameras", "vehicle", "drone", "detected"] as const;
export type Question = (typeof QUESTIONS)[number];
/** NOT_USED: there was nothing to judge, such as drone advice, which does not exist yet */
export const ANSWERS = ["YES", "PARTLY", "NO", "NOT_USED"] as const;
export type Feedback = Record<Question, (typeof ANSWERS)[number]>;
export interface Closed { at: string; role: string; answers: Feedback; note: string | null }

export async function readClosed(pool: Pool, incidentId: string): Promise<Closed | null> {
  const x = (await pool.query("SELECT * FROM raise112.incident_feedback WHERE incident_id = $1", [incidentId])).rows[0];
  return x ? { at: x.closed_at.toISOString(), role: x.role_key, answers: x.answers, note: x.note } : null;
}

/** The caller must have checked their right to the incident. Tasks that were accepted and not done keep it open. */
export async function closeIncident(pool: Pool, who: Caller, role: string, incidentId: string, answers: Feedback, note?: string): Promise<"OK" | "CLOSED" | "TASKS_OPEN"> {
  return inTransaction(pool, async (c) => {
    await c.query("SELECT 1 FROM raise112.incident WHERE incident_id = $1 FOR UPDATE", [incidentId]);
    if ((await c.query("SELECT 1 FROM raise112.incident_feedback WHERE incident_id = $1", [incidentId])).rowCount) return "CLOSED";
    if ((await c.query("SELECT 1 FROM raise112.investigation_task WHERE incident_id = $1 AND state = 'ACCEPTED' LIMIT 1", [incidentId])).rowCount) return "TASKS_OPEN";
    await c.query(
      "INSERT INTO raise112.incident_feedback (incident_id, answers, note, rule_version, user_id, role_key) SELECT $1, $2, $3, risk_rule_version, $4, $5 FROM raise112.incident WHERE incident_id = $1",
      [incidentId, JSON.stringify(answers), note ?? null, who.userId, role],
    );
    await addUpdate(c, incidentId, "CLOSED", {}, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: "INCIDENT_CLOSED", entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { answers } });
    return "OK";
  });
}
