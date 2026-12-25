// Tasks (FR-TASK): suggested by fixed rules from the pack. A suggestion binds nobody: an officer accepts or rejects each
// (AC-TASK-1), and accepting names the officer responsible.
import type { Pool, PoolClient } from "pg";
import { writeAudit } from "../audit";
import { inTransaction } from "../db";
import type { Caller } from "../incidents";
import { addUpdate } from "../understanding/store";
import { holdOpen } from "./ask";
import type { PackContent } from "./pack";

export const TASK_KINDS = ["CAMERA", "VEHICLE", "ANPR", "RELEASED", "DESCRIPTION", "NEIGHBOURS"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const PRIORITIES = ["HIGH", "MEDIUM", "LOW"] as const;
export type Priority = (typeof PRIORITIES)[number];
export type TaskState = "SUGGESTED" | "ACCEPTED" | "REJECTED" | "DONE";
/** First values, to be checked by an experienced investigating officer: how urgent, and hours until it is due. */
export const TASK_RULES: Readonly<Record<TaskKind, { priority: Priority; hours: number }>> = {
  CAMERA: { priority: "HIGH", hours: 6 }, // recordings are overwritten
  ANPR: { priority: "HIGH", hours: 2 },
  VEHICLE: { priority: "HIGH", hours: 4 },
  DESCRIPTION: { priority: "HIGH", hours: 4 },
  RELEASED: { priority: "MEDIUM", hours: 24 },
  NEIGHBOURS: { priority: "MEDIUM", hours: 48 },
};
const MOST_CAMERAS = 3;
const MOST_VEHICLES = 3;

export interface Suggestion { kind: TaskKind; subject: string; detail: Record<string, unknown> }
export function tasksFrom(p: PackContent): Suggestion[] {
  const has = (name: string) => p.summary.facts.some((f) => f.name === name);
  const cars = p.vehicles?.vehicles ?? [];
  return [
    ...(p.cameras?.listed ?? []).filter((c) => c.working).slice(0, MOST_CAMERAS).map((c): Suggestion => ({ kind: "CAMERA", subject: c.id, detail: { name: c.name, distanceM: c.distanceM, ...p.cameras!.footage } })),
    // with more than a few that fit, checking each one is no task but a search
    ...(cars.length <= MOST_VEHICLES ? cars : cars.filter((v) => v.linkedToCrime).slice(0, MOST_VEHICLES)).map((v): Suggestion => ({ kind: "VEHICLE", subject: v.registration, detail: { registration: v.registration, linkedToCrime: v.linkedToCrime } })),
    ...(has("vehicle_number") ? [{ kind: "ANPR", subject: "number", detail: {} } as Suggestion] : []),
    ...(p.leads && p.leads.released > 0 ? [{ kind: "RELEASED", subject: "released", detail: { n: p.leads.released } } as Suggestion] : []), // how many, never who
    ...(has("offender_description") ? [] : [{ kind: "DESCRIPTION", subject: "offender", detail: {} } as Suggestion]),
    ...(p.similar?.items.length ? [{ kind: "NEIGHBOURS", subject: "similar", detail: { n: p.similar.itemsTotal ?? p.similar.items.length } } as Suggestion] : []),
  ];
}

/** Adds what was not suggested before. What an officer has decided stays as it is. Returns how many are new. */
export async function suggestTasks(c: PoolClient, incidentId: string, p: PackContent): Promise<number> {
  let added = 0;
  for (const s of tasksFrom(p)) {
    const { priority, hours } = TASK_RULES[s.kind];
    added += (await c.query(
      "INSERT INTO raise112.investigation_task (incident_id, kind, subject, detail, priority, due_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 hour') ON CONFLICT DO NOTHING",
      [incidentId, s.kind, s.subject, JSON.stringify(s.detail), priority, hours],
    )).rowCount ?? 0;
  }
  return added;
}

export interface TaskView { taskId: string; kind: TaskKind; detail: Record<string, unknown>; priority: Priority; dueAt: string; state: TaskState; owner: { userId: string; username: string | null } | null; notes: { at: string; role: string | null; text: string }[] }
export async function readTasks(pool: Pool, incidentId: string): Promise<TaskView[]> {
  const [tasks, notes] = await Promise.all([
    pool.query(
      `SELECT t.*, o.username FROM raise112.investigation_task t LEFT JOIN raise112.officer o ON o.user_id = t.owner_id WHERE t.incident_id = $1
        ORDER BY array_position(ARRAY['SUGGESTED', 'ACCEPTED', 'DONE', 'REJECTED'], t.state), array_position(ARRAY['HIGH', 'MEDIUM', 'LOW'], t.priority), t.due_at, t.task_id`, [incidentId]),
    pool.query("SELECT at, role_key, body FROM raise112.incident_update WHERE incident_id = $1 AND kind = 'TASK' AND body->>'note' IS NOT NULL ORDER BY update_id", [incidentId]),
  ]);
  return tasks.rows.map((t) => ({
    taskId: t.task_id, kind: t.kind, detail: t.detail, priority: t.priority, dueAt: t.due_at.toISOString(), state: t.state, owner: t.owner_id ? { userId: t.owner_id, username: t.username } : null,
    notes: notes.rows.filter((n) => n.body.taskId === t.task_id).map((n) => ({ at: n.at.toISOString(), role: n.role_key, text: n.body.note })),
  }));
}

export type TaskChange =
  | { action: "ACCEPT"; ownerId?: string; priority?: Priority; dueAt?: string }
  | { action: "REJECT" | "DONE" | "REOPEN" | "NOTE" };
export type TaskRefusal = "CLOSED" | "TASK_UNKNOWN" | "TASK_CHANGED" | "OWNER_UNKNOWN" | "DUE_INVALID" | "NOTE_NEEDED";
const FROM: Record<Exclude<TaskChange["action"], "NOTE">, TaskState[]> = { ACCEPT: ["SUGGESTED", "REJECTED"], REJECT: ["SUGGESTED", "ACCEPTED"], DONE: ["ACCEPTED"], REOPEN: ["DONE"] };
const TO = { ACCEPT: "ACCEPTED", REJECT: "REJECTED", DONE: "DONE", REOPEN: "ACCEPTED" } as const;

/** `seen` is the state on the officer's screen, so that two officers do not decide over each other. The caller must have checked their right to the incident. */
export async function changeTask(pool: Pool, who: Caller, role: string, incidentId: string, taskId: string, seen: TaskState, d: TaskChange, note?: string): Promise<"OK" | TaskRefusal> {
  return inTransaction(pool, async (c) => {
    if (!(await holdOpen(c, incidentId))) return "CLOSED";
    const assigned = async (userId: string) => !!(await c.query("SELECT 1 FROM raise112.incident_assignment WHERE incident_id = $1 AND user_id = $2 AND role_key = 'investigating_officer'", [incidentId, userId])).rowCount;
    if (role === "investigating_officer" && !(await assigned(who.userId))) return "TASK_UNKNOWN"; // taken off the incident while this waited
    const t = (await c.query("SELECT * FROM raise112.investigation_task WHERE task_id = $1 AND incident_id = $2", [taskId, incidentId])).rows[0];
    if (!t) return "TASK_UNKNOWN";
    let owner: string | null = t.owner_id;
    if (d.action === "NOTE") {
      if (!note) return "NOTE_NEEDED";
    } else {
      if (t.state !== seen || !FROM[d.action].includes(t.state)) return "TASK_CHANGED";
      const accept = d.action === "ACCEPT" ? d : null;
      if (accept) {
        owner = accept.ownerId ?? who.userId;
        // the officer accepting it, or an investigating officer on this incident: nobody else could open the task
        if (owner !== who.userId && !(await assigned(owner))) return "OWNER_UNKNOWN";
        if (accept.dueAt && !(Date.parse(accept.dueAt) > Date.now())) return "DUE_INVALID";
      }
      // accepted after the suggested time has passed: the hours count from now, or it would be late at once
      await c.query("UPDATE raise112.investigation_task SET state = $2, owner_id = $3, priority = COALESCE($4, priority), due_at = COALESCE($5::timestamptz, CASE WHEN $6 AND due_at < clock_timestamp() THEN clock_timestamp() + $7 * interval '1 hour' ELSE due_at END), decided_at = clock_timestamp() WHERE task_id = $1", [taskId, TO[d.action], owner, accept?.priority ?? null, accept?.dueAt ?? null, !!accept, TASK_RULES[t.kind as TaskKind].hours]);
    }
    await addUpdate(c, incidentId, "TASK", { taskId, kind: t.kind, action: d.action, ...(note ? { note } : {}) }, { userId: who.userId, role });
    await writeAudit(c, { actorId: who.userId, roles: who.roles, action: `TASK_${d.action}`, entityType: "incident", entityId: incidentId, outcome: "ALLOWED", detail: { task: taskId, kind: t.kind, before: t.state, ...(d.action === "ACCEPT" ? { owner } : {}) } });
    return "OK";
  });
}
