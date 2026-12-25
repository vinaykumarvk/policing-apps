import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { INVESTIGATION_ROLES, type RaiseRole } from "../access";
import { writeAudit } from "../audit";
import type { Caller, VisibleIncident } from "../incidents";
import { addEvidence, MOST_BYTES, openEvidence, readEvidence } from "./evidence";
import { ANSWERS, closeIncident, QUESTIONS, readClosed, type Feedback } from "./feedback";
import { packAbout, readPack, readSubject, requestPack } from "./pack";
import { changeTask, PRIORITIES, readTasks, type TaskChange, type TaskState } from "./tasks";

interface Shared {
  pool: Pool;
  uuid: string;
  idParams: object;
  /** letters, no control characters */
  plain: (text: string) => boolean;
  toChange: (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, action: string, roles: readonly RaiseRole[]) => Promise<{ c: Caller; i: VisibleIncident } | null>;
}
const EMPTY = { type: ["object", "null"], additionalProperties: false, properties: {} };
const SAID: Record<string, string> = {
  MAKING: "A pack is being made", TASK_CHANGED: "Someone changed this task meanwhile", OWNER_UNKNOWN: "Choose an investigating officer on this incident", DUE_INVALID: "The deadline must be in the future", NOTE_NEEDED: "Write the note as ordinary text",
  FILE_INVALID: "The file did not arrive whole", FILE_TOO_BIG: "At most 7 MB", FILE_TYPE: "Only JPEG, PNG, PDF and MP4", FILE_KNOWN: "This file is on the incident already", TOO_MANY_FILES: "No more files on this incident",
  CLOSED: "This incident is closed", TASKS_OPEN: "Finish or reject the accepted tasks first",
};
const refuse = (reply: FastifyReply, code: string) => reply.code(code === "TASK_UNKNOWN" ? 404 : ["MAKING", "TASK_CHANGED", "FILE_KNOWN", "TOO_MANY_FILES", "CLOSED", "TASKS_OPEN"].includes(code) ? 409 : 400).send({ error: { code, message: SAID[code] ?? "No such task on this incident" } });

export function registerInvestigationRoutes(app: FastifyInstance, d: Shared): void {
  const roleOf = (i: VisibleIncident) => i.via.find((r) => INVESTIGATION_ROLES.includes(r))!;
  /** The incident, when the caller may work on it and it is still open. Each change looks again once it holds the incident. */
  const toWork = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, action: string) => {
    const w = await d.toChange(request, reply, action, INVESTIGATION_ROLES);
    if (!w || !(await readClosed(d.pool, w.i.incidentId))) return w;
    refuse(reply, "CLOSED");
    return null;
  };

  // everything of the investigation in one answer; looking is recorded first
  app.post<{ Params: { id: string } }>("/api/v1/incidents/:id/investigation", { schema: { params: d.idParams, body: EMPTY } }, async (request, reply) => {
    const w = await d.toChange(request, reply, "INVESTIGATION_VIEW", INVESTIGATION_ROLES);
    if (!w) return reply;
    const id = w.i.incidentId;
    const [{ pack, making }, tasks, evidence, closed, now] = await Promise.all([readPack(d.pool, id), readTasks(d.pool, id), readEvidence(d.pool, id), readClosed(d.pool, id), readSubject(d.pool, id)]);
    await writeAudit(d.pool, { actorId: w.c.userId, roles: w.c.roles, action: "INVESTIGATION_VIEW", entityType: "incident", entityId: id, outcome: "ALLOWED", detail: { pack: pack?.packId ?? null, tasks: tasks.length, evidence: evidence.length } });
    // stale: more or something else is known than when the pack was made
    return { pack: pack && { ...pack, stale: !!now && pack.content?.about !== packAbout(now) }, making, tasks, evidence, closed, userId: w.c.userId, asOf: w.i.changedAt };
  });

  app.post<{ Params: { id: string } }>("/api/v1/incidents/:id/pack", { schema: { params: d.idParams, body: EMPTY } }, async (request, reply) => {
    const w = await toWork(request, reply, "PACK_ASKED");
    if (!w) return reply;
    const r = await requestPack(d.pool, w.c, w.i.incidentId);
    return r === "OK" ? reply.code(202).send({ ok: true }) : refuse(reply, r);
  });

  app.post<{ Params: { id: string; taskId: string }; Body: { action: TaskChange["action"]; seen: TaskState; ownerId?: string; priority?: (typeof PRIORITIES)[number]; dueAt?: string; note?: string } }>(
    "/api/v1/incidents/:id/tasks/:taskId",
    {
      schema: {
        params: { type: "object", required: ["id", "taskId"], properties: { id: { type: "string", pattern: d.uuid }, taskId: { type: "string", pattern: d.uuid } } },
        body: {
          type: "object", additionalProperties: false, required: ["action", "seen"],
          properties: { action: { enum: ["ACCEPT", "REJECT", "DONE", "REOPEN", "NOTE"] }, seen: { enum: ["SUGGESTED", "ACCEPTED", "REJECTED", "DONE"] }, ownerId: { type: "string", minLength: 1, maxLength: 200 }, priority: { enum: [...PRIORITIES] }, dueAt: { type: "string", format: "date-time" }, note: { type: "string", maxLength: 1000 } },
        },
      },
    },
    async (request, reply) => {
      const w = await toWork(request, reply, "TASK_CHANGE");
      if (!w) return reply;
      const { action, seen, ownerId, priority, dueAt } = request.body;
      const note = request.body.note?.trim() || undefined;
      if ((note && !d.plain(note)) || (ownerId && !d.plain(ownerId))) return refuse(reply, "NOTE_NEEDED");
      const r = await changeTask(d.pool, w.c, roleOf(w.i), w.i.incidentId, request.params.taskId, seen, action === "ACCEPT" ? { action, ownerId, priority, dueAt } : { action }, note);
      return r === "OK" ? { ok: true } : refuse(reply, r);
    },
  );

  app.post<{ Params: { id: string }; Body: { name: string; base64: string; taskId?: string } }>(
    "/api/v1/incidents/:id/evidence",
    { schema: { params: d.idParams, body: { type: "object", additionalProperties: false, required: ["name", "base64"], properties: { name: { type: "string", minLength: 1, maxLength: 200 }, base64: { type: "string", minLength: 4, maxLength: Math.ceil(MOST_BYTES / 3) * 4 + 4 }, taskId: { type: "string", pattern: d.uuid } } } } },
    async (request, reply) => {
      const w = await toWork(request, reply, "EVIDENCE_ADDED");
      if (!w) return reply;
      const name = request.body.name.trim();
      if (!name || !d.plain(name)) return refuse(reply, "FILE_INVALID");
      const r = await addEvidence(d.pool, w.c, roleOf(w.i), w.i.incidentId, { ...request.body, name });
      return typeof r === "string" ? refuse(reply, r) : reply.code(201).send(r);
    },
  );
  app.post<{ Params: { id: string; evidenceId: string } }>(
    "/api/v1/incidents/:id/evidence/:evidenceId/open",
    { schema: { params: { type: "object", required: ["id", "evidenceId"], properties: { id: { type: "string", pattern: d.uuid }, evidenceId: { type: "string", pattern: d.uuid } } }, body: EMPTY } },
    async (request, reply) => {
      const w = await d.toChange(request, reply, "EVIDENCE_OPENED", INVESTIGATION_ROLES);
      if (!w) return reply;
      const f = await openEvidence(d.pool, w.c, w.i.incidentId, request.params.evidenceId);
      if (!f) return reply.code(404).send({ error: { code: "EVIDENCE_UNKNOWN", message: "No such file on this incident" } });
      // never shown as a page of this site, whatever is in it
      return reply.header("content-type", f.mediaType).header("content-disposition", "attachment").header("x-content-type-options", "nosniff").send(f.content);
    },
  );

  const answer = { enum: [...ANSWERS] };
  app.post<{ Params: { id: string }; Body: { answers: Feedback; note?: string } }>(
    "/api/v1/incidents/:id/close",
    { schema: { params: d.idParams, body: { type: "object", additionalProperties: false, required: ["answers"], properties: { answers: { type: "object", additionalProperties: false, required: [...QUESTIONS], properties: Object.fromEntries(QUESTIONS.map((q) => [q, answer])) }, note: { type: "string", maxLength: 1000 } } } } },
    async (request, reply) => {
      const w = await d.toChange(request, reply, "INCIDENT_CLOSED", INVESTIGATION_ROLES);
      if (!w) return reply;
      const note = request.body.note?.trim() || undefined;
      if (note && !d.plain(note)) return refuse(reply, "NOTE_NEEDED");
      const r = await closeIncident(d.pool, w.c, roleOf(w.i), w.i.incidentId, request.body.answers, note);
      return r === "OK" ? { ok: true } : refuse(reply, r);
    },
  );
}
