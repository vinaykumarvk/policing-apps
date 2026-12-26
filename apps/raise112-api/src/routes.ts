import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { logInfo } from "@puda/api-core";
import { readRecording, startDemo, type SourceConfig, type SourceConfigs } from "@puda/api-integrations";
import { ASSIGN_ROLES, CAMERA_ROLES, CORRECT_ROLES, DISPATCH_ROLES, FIELD_ROLES, INSIGHT_ROLES, INVESTIGATION_ROLES, knownRoles, LEAD_ROLES, LINE_ROLES, NEARBY_ROLES, NOTE_ROLES, OVERRIDE_ROLES, ROUTE_ROLES, SOUND_ROLES, TEAM_ROLES, VEHICLE_ROLES, viewFor, WATCH_ROLES, type AssignedRole, type IncidentData, type RaiseRole } from "./access";
import { verifyAudit, writeAudit } from "./audit";
import { findNearby, MAX_DAYS, PERIOD_DAYS } from "./geo/nearby";
import { DAY } from "./geo/repeats";
import { visibleIncidents, type Caller, type VisibleIncident } from "./incidents";
import { insights } from "./insights";
import { registerInvestigationRoutes } from "./investigation/routes";
import { tokenEnd, type LiveUpdates } from "./live";
import { camerasAbout, findCameras } from "./leads/cameras";
import { registerCommandRoutes } from "./command/routes";
import { LEAST_DAYS, MOST_DAYS, retentionHistory, saveRetention, type Periods } from "./retention";
import { DIRECTIONS, type Direction } from "./leads/direction";
import { findSuspects, leadsAbout } from "./leads/suspects";
import { advise, chosenUnits, decide, patrolAbout, readDecisions, readMeet, saveAdvice, takenElsewhere, SLOTS, type Decision } from "./patrol/advice";
import { pointOf, VEHICLE_TYPES, type Subject } from "./risk/findings";
import { BANDS, PARTS, type Band, type RuleChange } from "./risk/score";
import { answersOf, overrideColour, readScores, rulesHistory, saveRules, type ScoreView } from "./risk/store";
import { myTurn, type RoadMap } from "./routing/roads";
import { findRoutes, routesAbout } from "./routing/routes";
import { COLOURS } from "./understanding/lexicon";
import { assign, mayAssign, officersFor, readAssigned, rememberOfficer } from "./team";
import { addNote, correctCategory, decideFact, readKnown, readTimeline, type Known } from "./understanding/store";
import { CATEGORIES, FACTS, SAFETY_FACTS, type Category, type FactName } from "./understanding/vocabulary";
import { findVehicles, plateOf, type VehicleAsk } from "./vehicle/search";
import { countSightings, endWatch, markUsed, lastSightings, readWatches, startWatch } from "./vehicle/watch";

/** RAISE-112 serves one police force. platform-api refuses other tenants a token; this is the second barrier. */
export const RAISE_AUDIENCE = "raise112";
export const RAISE_TENANT = "telangana-police";
const UUID = "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$";
const LIST_FIELDS = ["category", "place", "weapon", "safetyWarning", "risk", "score"] as const;

function caller(request: FastifyRequest): Caller {
  const u = request.authUser;
  return { userId: u?.userId ?? "", roles: knownRoles(u?.roles), scope: u?.scopePaths ?? [] };
}

const may = (i: VisibleIncident, roles: readonly RaiseRole[]) => i.via.some((r) => roles.includes(r));
const deny = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your role cannot do this" } });
const head = (i: VisibleIncident) => ({ incidentId: i.incidentId, areaPath: i.areaPath, receivedAt: i.receivedAt, updatedAt: i.updatedAt, changedAt: i.changedAt, isDemo: i.isDemo, aiState: i.aiState });
const subjectOf = (i: VisibleIncident, known: Known): Subject => ({ incidentId: i.incidentId, sourceRef: i.sourceRef, receivedAt: Date.parse(i.receivedAt), place: i.data.place, known });
const ID_PARAMS = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: UUID } } } as const;
/** The motorcycle of the made-up call, read by a camera north of the scene. */
const DEMO_SIGHTING = { registration: "TS09XX4587", latitude: 17.4531, longitude: 78.4603 };
/** The made-up telephone calls that the simulator can play. */
const RECORDED = ["chain-snatching-te", "followed-hi", "house-fire-en", "loud-music-mixed"] as const;
type Recorded = (typeof RECORDED)[number];
const CONTROL = /[\u0000-\u0008\u000e-\u001f\u007f]/;
/** 30 February has the form of a time but is none, and the database knows no year 0 */
const isTime = (s: string) => { const d = new Date(s); return !Number.isNaN(d.getTime()) && d.getUTCFullYear() > 0 && d.toISOString() === s; };
/** Letters and digits, so that a reason of invisible characters is none. */
const isReason = (s: string) => (s.match(/[\p{L}\p{M}\p{N}]/gu)?.length ?? 0) >= 5 && !CONTROL.test(s);

/** The incident as 112 sent it, plus what was understood from it. A removed fact is no longer shown as true. */
function withKnown(i: VisibleIncident, k: Known, score: ScoreView | undefined): IncidentData {
  const now = new Map(k.facts.filter((f) => f.status !== "REMOVED").map((f) => [f.name as string, f.value]));
  const join = (...names: FactName[]) => names.map((n) => now.get(n)).filter(Boolean).join(" ") || undefined;
  const warnings = SAFETY_FACTS.filter((n) => now.has(n));
  const extra: IncidentData = {
    category: k.category?.category,
    weapon: join("weapon_type"),
    direction: join("direction"),
    vehicle: join("vehicle_colour", "vehicle_type", "vehicle_number"),
    description: join("offender_count", "offender_description"),
    safetyWarning: warnings.length ? [...warnings] : undefined,
    classification: k.category ?? undefined,
    facts: k.facts.length ? k.facts : undefined,
    risk: score && { band: score.inUse, calculated: score.inUse === score.band ? null : score.band, safetyRule: score.floor?.id ?? null, confidenceBand: score.confidenceBand },
    score,
  };
  return { ...i.data, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)) };
}

export function registerRaiseRoutes(app: FastifyInstance, d: { pool: Pool; sources: SourceConfigs; demo?: SourceConfig; roads: RoadMap | null; speech: boolean; live: LiveUpdates | null }): void {
  app.addHook("preHandler", async (request, reply) => {
    if (!request.routeOptions.url?.startsWith("/api/")) return; // /health and /ready have no user
    reply.header("cache-control", "no-store");
    if (request.authUser?.tenant === RAISE_TENANT) return;
    const c = caller(request);
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "TENANT_CHECK", entityType: "app", outcome: "DENIED" });
    return deny(reply);
  });

  registerCommandRoutes(app, { ...d, caller, deny });
  app.get("/api/v1/auth/me", async (request) => {
    const c = caller(request);
    await rememberOfficer(d.pool, c, request.authUser?.username ?? "");
    return { userId: c.userId, username: request.authUser?.username, roles: c.roles, scope: c.scope };
  });

  app.get<{ Querystring: { limit?: number } }>(
    "/api/v1/incidents",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } } } },
    async (request) => {
      const c = caller(request);
      const rows = await visibleIncidents(d.pool, c, { limit: request.query.limit, urgentFirst: true });
      const ids = rows.map((i) => i.incidentId);
      const [known, scores, chosen, seen] = await Promise.all([readKnown(d.pool, ids), readScores(d.pool, ids), chosenUnits(d.pool, ids), lastSightings(d.pool, rows.filter((i) => may(i, VEHICLE_ROLES)).map((i) => i.incidentId))]);
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "INCIDENT_LIST", entityType: "incident", outcome: "ALLOWED", detail: { count: rows.length, ...(seen.size ? { sightings_of: [...seen.keys()] } : {}) } });
      return {
        incidents: rows.map((i) => {
          const v = viewFor(i.via, withKnown(i, known.get(i.incidentId)!, scores.get(i.incidentId))).data;
          return { ...head(i), seen: seen.get(i.incidentId), ...(may(i, ROUTE_ROLES) ? { unit: chosen.get(i.incidentId) ?? null } : {}), data: Object.fromEntries(LIST_FIELDS.filter((f) => f in v).map((f) => [f, v[f]])) };
        }),
      };
    },
  );

  // For open screens: has anything changed? Neither answer says anything about a call, so they are not recorded as views.
  app.get("/api/v1/changes", async (request) => {
    const rows = await visibleIncidents(d.pool, caller(request), { limit: 100, urgentFirst: true, withoutData: true });
    // every row counts, not the newest time: of two changes made together the later one saved can carry the earlier time
    return { mark: createHash("sha256").update(rows.map((i) => `${i.incidentId} ${i.changedAt}`).join("\n")).digest("hex") };
  });
  // Says only that something has changed; the screen then asks as above. No answer here is a fault: it asks every few seconds instead.
  app.get("/api/v1/live", { config: { staysOpen: true } }, async (request, reply) => {
    const c = caller(request);
    if (!c.roles.some((r) => r !== "administrator")) {
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "LIVE_OPEN", entityType: "app", outcome: "DENIED" });
      return deny(reply);
    }
    if (d.live && (await d.live.open(c, reply.raw, tokenEnd(request.headers, `pp_at_${RAISE_AUDIENCE}`)))) return reply.hijack();
    return reply.code(503).send({ error: { code: "LIVE_UNAVAILABLE", message: "Ask every few seconds instead" } });
  });
  app.get<{ Params: { id: string } }>("/api/v1/incidents/:id/state", { schema: { params: ID_PARAMS } }, async (request, reply) => {
    const [i] = await visibleIncidents(d.pool, caller(request), { incidentId: request.params.id, limit: 1 });
    return i ? { aiState: i.aiState, changedAt: i.changedAt, ...(may(i, VEHICLE_ROLES) ? { sightings: await countSightings(d.pool, i.incidentId) } : {}) } : reply.code(404).send({ error: { code: "INCIDENT_NOT_FOUND", message: "No such incident in your work" } });
  });

  // POST, because looking is recorded. The view is recorded first: if the record fails, nothing is shown.
  app.post<{ Params: { id: string }; Body: object | null }>(
    "/api/v1/incidents/:id/view",
    {
      schema: {
        params: ID_PARAMS,
        body: { type: ["object", "null"], additionalProperties: false, properties: {} },
      },
    },
    async (request, reply) => {
      const c = caller(request);
      const [i] = await visibleIncidents(d.pool, c, { incidentId: request.params.id, limit: 1 });
      if (!i) {
        await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "INCIDENT_VIEW", entityType: "incident", entityId: request.params.id, outcome: "DENIED" });
        // the same answer for "missing" and "not yours"
        return reply.code(404).send({ error: { code: "INCIDENT_NOT_FOUND", message: "No such incident in your work" } });
      }
      const [known, timeline, scores] = await Promise.all([readKnown(d.pool, [i.incidentId]), readTimeline(d.pool, i.incidentId, Object.keys(LINE_ROLES).filter((k) => !may(i, LINE_ROLES[k]))), readScores(d.pool, [i.incidentId])]);
      const subject = subjectOf(i, known.get(i.incidentId)!);
      const meet = may(i, FIELD_ROLES.meet) ? await readMeet(d.pool, i.incidentId, patrolAbout(subject)) : undefined;
      const data: IncidentData = { ...withKnown(i, known.get(i.incidentId)!, scores.get(i.incidentId)), timeline, ...(meet ? { meet } : {}) };
      const view = viewFor(i.via, data);
      const sightings = may(i, VEHICLE_ROLES) ? await countSightings(d.pool, i.incidentId) : undefined; // counted first, so that none is missed
      const watches = may(i, VEHICLE_ROLES) ? await readWatches(d.pool, i.incidentId, pointOf(subject)) : undefined;
      const decisions = may(i, ROUTE_ROLES) ? await readDecisions(d.pool, i.incidentId) : undefined;
      const cards = may(i, INSIGHT_ROLES) ? insights(i.via, subject, scores.get(i.incidentId), await answersOf(d.pool, i.incidentId), watches ?? [], decisions ?? [], (await takenElsewhere(d.pool, i.incidentId)).taken) : undefined;
      const team = may(i, TEAM_ROLES) ? await readAssigned(d.pool, i.incidentId) : undefined;
      await writeAudit(d.pool, {
        actorId: c.userId, roles: c.roles, action: "INCIDENT_VIEW", entityType: "incident", entityId: i.incidentId, outcome: "ALLOWED",
        detail: { via: i.via, fields: Object.keys(view.data).sort(), ...(cards ? { cards: cards.cards.map((x) => x.kind) } : {}), ...(watches?.length ? { watches: watches.map((w) => w.watchId) } : {}) },
      });
      return { ...head(i), ...view, via: i.via, insights: cards, team, decisions, watches, sightings, can: { correct: may(i, CORRECT_ROLES), note: may(i, NOTE_ROLES), sound: !!i.data.speech && may(i, SOUND_ROLES), nearby: may(i, NEARBY_ROLES), override: may(i, OVERRIDE_ROLES), leads: may(i, LEAD_ROLES), cameras: may(i, CAMERA_ROLES), routes: may(i, ROUTE_ROLES), dispatch: may(i, DISPATCH_ROLES), vehicles: may(i, VEHICLE_ROLES), watch: may(i, WATCH_ROLES), assign: mayAssign(i.via), investigate: may(i, INVESTIGATION_ROLES) }, about: { ...(may(i, LEAD_ROLES) ? { leads: leadsAbout(subject) } : {}), ...(may(i, CAMERA_ROLES) ? { cameras: camerasAbout(subject) } : {}), ...(may(i, ROUTE_ROLES) ? { routes: routesAbout(subject), patrol: patrolAbout(subject) } : {}) } };
    },
  );

  /** The incident, when it is in the caller's work and their role there allows the change. Otherwise the refusal is sent. */
  async function toChange(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, action: string, roles: readonly RaiseRole[]): Promise<{ c: Caller; i: VisibleIncident } | null> {
    const c = caller(request);
    const [i] = await visibleIncidents(d.pool, c, { incidentId: request.params.id, limit: 1 });
    if (i && may(i, roles)) return { c, i };
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action, entityType: "incident", entityId: request.params.id, outcome: "DENIED" });
    if (i) deny(reply);
    else reply.code(404).send({ error: { code: "INCIDENT_NOT_FOUND", message: "No such incident in your work" } });
    return null;
  }

  app.post<{ Params: { id: string }; Body: { category: Category } }>(
    "/api/v1/incidents/:id/category",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["category"], properties: { category: { enum: [...CATEGORIES] } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "CATEGORY_SET", CORRECT_ROLES);
      if (!w) return reply;
      await correctCategory(d.pool, w.c, w.i.incidentId, request.body.category);
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { name: FactName; action: "confirm" | "remove"; value?: string } }>(
    "/api/v1/incidents/:id/facts",
    {
      schema: {
        params: ID_PARAMS,
        body: { type: "object", additionalProperties: false, required: ["name", "action"], properties: { name: { enum: [...FACTS] }, action: { enum: ["confirm", "remove"] }, value: { type: "string", maxLength: 100 } } },
      },
    },
    async (request, reply) => {
      const w = await toChange(request, reply, "FACT_SET", CORRECT_ROLES);
      if (!w) return reply;
      const value = request.body.value?.trim() || undefined;
      if (value && CONTROL.test(value)) return reply.code(400).send({ error: { code: "VALUE_INVALID", message: "Use ordinary text" } });
      const r = await decideFact(d.pool, w.c, w.i.incidentId, request.body.name, request.body.action, value);
      if (r === "NOT_STATED") return reply.code(409).send({ error: { code: r, message: "This fact is not on the incident" } });
      if (r === "VALUE_NEEDED") return reply.code(400).send({ error: { code: r, message: "Say what the fact is" } });
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { text: string } }>(
    "/api/v1/incidents/:id/notes",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", maxLength: 1000 } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "NOTE_ADD", NOTE_ROLES);
      if (!w) return reply;
      const text = request.body.text.trim();
      if (!text || CONTROL.test(text)) return reply.code(400).send({ error: { code: "NOTE_INVALID", message: "Write the note as ordinary text" } });
      await addNote(d.pool, w.c, w.i.via.find((r) => NOTE_ROLES.includes(r))!, w.i.incidentId, text);
      return reply.code(201).send({ ok: true });
    },
  );

  // The call itself, to compare with the text. It is fetched each time and never stored here. Recorded first, like every look.
  app.post<{ Params: { id: string }; Body: object | null }>("/api/v1/incidents/:id/sound", { schema: { params: ID_PARAMS, body: { type: ["object", "null"], additionalProperties: false, properties: {} } } }, async (request, reply) => {
    const w = await toChange(request, reply, "SOUND_HEARD", SOUND_ROLES);
    if (!w) return reply;
    if (!w.i.data.speech || d.demo?.mode !== "simulator") return reply.code(404).send({ error: { code: "NO_SOUND", message: "This call has no sound" } });
    await writeAudit(d.pool, { actorId: w.c.userId, roles: w.c.roles, action: "SOUND_HEARD", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED" });
    const r = await readRecording(d.demo, w.i.sourceRef);
    return r.status === "ok" ? { wav: r.wav, atMs: r.atMs } : reply.code(503).send({ error: { code: "SOUND_UNAVAILABLE", message: "The sound did not come" } });
  });

  // The officers who could be put on this incident. Names of colleagues: on record as a look, like every other name.
  app.post<{ Params: { id: string }; Body: object | null }>("/api/v1/incidents/:id/officers", { schema: { params: ID_PARAMS, body: { type: ["object", "null"], additionalProperties: false, properties: {} } } }, async (request, reply) => {
    const w = await toChange(request, reply, "OFFICERS_VIEW", ASSIGN_ROLES.first_responder);
    if (!w) return reply;
    const officers = await officersFor(d.pool, w.i.areaPath, mayAssign(w.i.via));
    await writeAudit(d.pool, { actorId: w.c.userId, roles: w.c.roles, action: "OFFICERS_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED", detail: { officers: officers.length } });
    return { officers };
  });
  app.post<{ Params: { id: string }; Body: { userId: string; role: AssignedRole; on: boolean } }>(
    "/api/v1/incidents/:id/assignments",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["userId", "role", "on"], properties: { userId: { type: "string", minLength: 1, maxLength: 200 }, role: { enum: Object.keys(ASSIGN_ROLES) }, on: { type: "boolean" } } } } },
    async (request, reply) => {
      const { userId, role, on } = request.body;
      if (CONTROL.test(userId)) return reply.code(400).send({ error: { code: "VALUE_INVALID", message: "Use ordinary text" } });
      const w = await toChange(request, reply, on ? "OFFICER_ASSIGNED" : "OFFICER_REMOVED", ASSIGN_ROLES[role]);
      if (!w) return reply;
      const r = await assign(d.pool, w.c, w.i.via.find((x) => ASSIGN_ROLES[role].includes(x))!, w.i, userId, role, on);
      return r === "OK" ? { ok: true } : reply.code(409).send({ error: { code: r, message: r === "OFFICER_UNKNOWN" ? "This officer cannot be assigned here" : r === "HAS_TASKS" ? "This officer still has accepted tasks here" : "Someone changed this meanwhile" } });
    },
  );

  // The period ends when the call came in, so the answer is the same whenever it is asked. Without a category in the request
  // the incident's own is used; null asks for every category.
  app.post<{ Params: { id: string }; Body: { radiusM?: number; days?: number; from?: string; to?: string; category?: Category | null; mo?: string } | null }>(
    "/api/v1/incidents/:id/nearby",
    {
      schema: {
        params: ID_PARAMS,
        body: {
          type: ["object", "null"], additionalProperties: false,
          properties: {
            radiusM: { type: "integer", minimum: 100, maximum: 10_000 }, days: { enum: [...PERIOD_DAYS] }, from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" },
            category: { enum: [...CATEGORIES, null] }, mo: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const w = await toChange(request, reply, "NEARBY_VIEW", NEARBY_ROLES);
      if (!w) return reply;
      const b = request.body ?? {};
      const to = Math.min(Date.now(), Date.parse(b.to ?? w.i.receivedAt)); // days that have not happened yet are not quiet days
      const from = b.from ? Date.parse(b.from) : to - (b.days ?? 90) * DAY;
      if (!b.from !== !b.to || !(from < to) || to - from > MAX_DAYS * DAY || (b.from && b.days)) {
        return reply.code(400).send({ error: { code: "PERIOD_INVALID", message: `Give a start and a later end, at most ${MAX_DAYS} days apart` } });
      }
      const known = (await readKnown(d.pool, [w.i.incidentId])).get(w.i.incidentId)!;
      const own = known.category?.category;
      const category = b.category !== undefined ? b.category : own && own !== "other" ? own : null;
      const found = await findNearby(d.sources, { incidentId: w.i.incidentId, sourceRef: w.i.sourceRef, place: w.i.data.place }, { radiusM: b.radiusM ?? 2000, from, to, category, mo: b.mo ?? null });
      await writeAudit(d.pool, {
        actorId: w.c.userId, roles: w.c.roles, action: "NEARBY_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED",
        detail: { radius_m: found.filter.radiusM, from: found.filter.from, to: found.filter.to, category, items: found.items.length },
      });
      return found;
    },
  );

  const readSubject = async (i: VisibleIncident) => subjectOf(i, (await readKnown(d.pool, [i.incidentId])).get(i.incidentId)!);

  // Names of people: only with a reason, every time, and nothing is shown before the look is on record (AC-07-5).
  app.post<{ Params: { id: string }; Body: { purpose: string } }>(
    "/api/v1/incidents/:id/leads",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["purpose"], properties: { purpose: { type: "string", maxLength: 300 } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "LEADS_VIEW", LEAD_ROLES);
      if (!w) return reply;
      const purpose = request.body.purpose.trim();
      if (!isReason(purpose)) return reply.code(400).send({ error: { code: "PURPOSE_INVALID", message: "Give a reason of at least 5 letters or digits" } });
      const found = await findSuspects(d.sources, await readSubject(w.i));
      await writeAudit(d.pool, {
        actorId: w.c.userId, roles: w.c.roles, action: "LEADS_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED", purpose,
        detail: { state: found.state, source: found.source?.status ?? null, people: found.leads.map((l) => l.personRef) }, // whose record was seen
      });
      return { ...found, asOf: w.i.changedAt };
    },
  );

  // `direction` left out: what the caller said. null: not known.
  app.post<{ Params: { id: string }; Body: { direction?: Direction | null } | null }>(
    "/api/v1/incidents/:id/cameras",
    { schema: { params: ID_PARAMS, body: { type: ["object", "null"], additionalProperties: false, properties: { direction: { enum: [...DIRECTIONS, null] } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "CAMERAS_VIEW", CAMERA_ROLES);
      if (!w) return reply;
      const found = await findCameras(d.sources, await readSubject(w.i), request.body?.direction, d.roads);
      await writeAudit(d.pool, {
        actorId: w.c.userId, roles: w.c.roles, action: "CAMERAS_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED",
        detail: { state: found.state, direction: found.direction, cameras: found.total },
      });
      return { ...found, asOf: w.i.changedAt };
    },
  );

  const WAY_BODY = { type: ["object", "null"], additionalProperties: false, properties: { direction: { enum: [...DIRECTIONS, null] } } } as const;
  type Way = { Params: { id: string }; Body: { direction?: Direction | null } | null };
  app.post<Way>("/api/v1/incidents/:id/routes", { schema: { params: ID_PARAMS, body: WAY_BODY } }, async (request, reply) => {
    const w = await toChange(request, reply, "ROUTES_VIEW", ROUTE_ROLES);
    if (!w) return reply;
    await myTurn();
    const found = findRoutes(d.roads, await readSubject(w.i), request.body?.direction);
    await writeAudit(d.pool, { actorId: w.c.userId, roles: w.c.roles, action: "ROUTES_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED", detail: { state: found.state, direction: found.direction, routes: found.routes.length } });
    return { ...found, asOf: w.i.changedAt };
  });

  app.post<Way>("/api/v1/incidents/:id/patrol", { schema: { params: ID_PARAMS, body: WAY_BODY } }, async (request, reply) => {
    const w = await toChange(request, reply, "PATROL_VIEW", ROUTE_ROLES);
    if (!w) return reply;
    const { taken, at } = await takenElsewhere(d.pool, w.i.incidentId);
    const advice = await advise(d.sources, d.roads, await readSubject(w.i), request.body?.direction, taken);
    const adviceId = await saveAdvice(d.pool, w.c, w.i.incidentId, advice, at);
    await writeAudit(d.pool, {
      actorId: w.c.userId, roles: w.c.roles, action: "PATROL_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED",
      detail: { advice: adviceId, state: advice.state, main: advice.main?.id ?? null, backup: advice.backup?.id ?? null, intercept: advice.intercept?.unit.id ?? null, units: advice.total, out_of_date: advice.outOfDate },
    });
    return { ...advice, adviceId, asOf: w.i.changedAt };
  });

  // Only a record of the decision: nothing is sent to a unit from here (AC-PAT-3).
  app.post<{ Params: { id: string }; Body: Decision & { adviceId: string } }>(
    "/api/v1/incidents/:id/patrol/decisions",
    {
      schema: {
        params: ID_PARAMS,
        body: { type: "object", additionalProperties: false, required: ["adviceId", "slot", "action"], properties: { adviceId: { type: "string", pattern: UUID }, slot: { enum: [...SLOTS] }, action: { enum: ["ACCEPT", "CHANGE", "REJECT"] }, unitId: { type: "string", maxLength: 200 }, reason: { type: "string", maxLength: 300 } } },
      },
    },
    async (request, reply) => {
      const w = await toChange(request, reply, "PATROL_DECIDED", DISPATCH_ROLES);
      if (!w) return reply;
      const { adviceId, slot, action, unitId } = request.body;
      if (unitId && CONTROL.test(unitId)) return reply.code(400).send({ error: { code: "VALUE_INVALID", message: "Use ordinary text" } });
      const reason = request.body.reason?.trim() || undefined;
      if (reason && CONTROL.test(reason)) return reply.code(400).send({ error: { code: "REASON_INVALID", message: "Use ordinary text" } });
      const r = await decide(d.pool, w.c, w.i.incidentId, adviceId, patrolAbout(await readSubject(w.i)), { slot, action, unitId, reason });
      if (r === "OK") return reply.code(201).send({ ok: true });
      return reply.code(r === "ADVICE_UNKNOWN" ? 404 : 409).send({ error: { code: r, message: "The advice has changed. Ask for units again" } });
    },
  );

  // A number is personal data: it is in the body, never in the address, and not in the audit record.
  app.post<{ Params: { id: string }; Body: VehicleAsk }>(
    "/api/v1/incidents/:id/vehicles",
    {
      schema: {
        params: ID_PARAMS,
        body: { type: "object", additionalProperties: false, properties: { plate: { type: "string", maxLength: 20 }, last4: { type: "string", pattern: "^[0-9]{4}$" }, colour: { enum: Object.keys(COLOURS) }, type: { enum: [...VEHICLE_TYPES] } } },
      },
    },
    async (request, reply) => {
      const w = await toChange(request, reply, "VEHICLES_VIEW", VEHICLE_ROLES);
      if (!w) return reply;
      const { plate: typed, ...rest } = request.body;
      const plate = typed === undefined ? undefined : plateOf(typed);
      if (plate === null || (!plate && !rest.last4)) return reply.code(400).send({ error: { code: "PLATE_INVALID", message: "Give at least four characters of the number, with ? for each one not known" } });
      const found = await findVehicles(d.sources, await readSubject(w.i), { plate, ...rest });
      await writeAudit(d.pool, {
        actorId: w.c.userId, roles: w.c.roles, action: "VEHICLES_VIEW", entityType: "incident", entityId: w.i.incidentId, outcome: "ALLOWED",
        detail: { by: Object.keys(request.body).sort(), state: found.state, source: found.source.status, total: found.total, vehicles: found.vehicles.map((v) => v.id) },
      });
      return found;
    },
  );

  app.post<{ Params: { id: string }; Body: { registration: string; reason: string } }>(
    "/api/v1/incidents/:id/watches",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["registration", "reason"], properties: { registration: { type: "string", maxLength: 20 }, reason: { type: "string", maxLength: 300 } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "VEHICLE_WATCH", WATCH_ROLES);
      if (!w) return reply;
      const [registration, reason] = [plateOf(request.body.registration), request.body.reason.trim()];
      if (!registration || registration.includes("?") || registration.length < 6) return reply.code(400).send({ error: { code: "PLATE_INVALID", message: "A watch needs the whole number" } });
      if (!isReason(reason)) return reply.code(400).send({ error: { code: "PURPOSE_INVALID", message: "Give a reason of at least 5 letters or digits" } });
      const r = await startWatch(d.pool, w.c, w.i.via.find((x) => WATCH_ROLES.includes(x))!, w.i.incidentId, registration, reason);
      return r === "OK" ? reply.code(201).send({ ok: true }) : reply.code(409).send({ error: { code: r, message: r === "WATCHED" ? "This vehicle is already watched" : "End another watch first" } });
    },
  );
  app.post<{ Params: { id: string; watchId: string }; Body: object | null }>(
    "/api/v1/incidents/:id/watches/:watchId/end",
    { schema: { params: { type: "object", required: ["id", "watchId"], properties: { id: { type: "string", pattern: UUID }, watchId: { type: "string", pattern: UUID } } }, body: { type: ["object", "null"], additionalProperties: false, properties: {} } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "VEHICLE_WATCH_END", WATCH_ROLES);
      if (!w) return reply;
      const r = await endWatch(d.pool, w.c, w.i.via.find((x) => WATCH_ROLES.includes(x))!, w.i.incidentId, request.params.watchId);
      return r === "OK" ? { ok: true } : reply.code(409).send({ error: { code: r, message: "This watch has already ended" } });
    },
  );

  app.post<{ Params: { id: string; watchId: string }; Body: { seenAt: string; used: boolean } }>(
    "/api/v1/incidents/:id/watches/:watchId/used",
    { schema: { params: { type: "object", required: ["id", "watchId"], properties: { id: { type: "string", pattern: UUID }, watchId: { type: "string", pattern: UUID } } }, body: { type: "object", additionalProperties: false, required: ["seenAt", "used"], properties: { seenAt: { type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$" }, used: { type: "boolean" } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "SIGHTING_USED", WATCH_ROLES);
      if (!w) return reply;
      const { seenAt, used } = request.body;
      const r = !isTime(seenAt) ? "NO_SIGHTING" : await markUsed(d.pool, w.c, w.i.via.find((x) => WATCH_ROLES.includes(x))!, w.i.incidentId, request.params.watchId, seenAt, used);
      return r === "OK" ? { ok: true } : reply.code(409).send({ error: { code: r, message: "This sighting is no longer kept" } });
    },
  );

  app.post<{ Params: { id: string }; Body: { band: Band | null; reason: string; seen: { band: Band; inUse: Band; safety: string[] } } }>(
    "/api/v1/incidents/:id/colour",
    { schema: { params: ID_PARAMS, body: { type: "object", additionalProperties: false, required: ["band", "reason", "seen"], properties: { band: { enum: [...BANDS, null] }, reason: { type: "string", maxLength: 300 }, seen: { type: "object", additionalProperties: false, required: ["band", "inUse", "safety"], properties: { band: { enum: [...BANDS] }, inUse: { enum: [...BANDS] }, safety: { type: "array", maxItems: 20, items: { type: "string", maxLength: 40 } } } } } } } },
    async (request, reply) => {
      const w = await toChange(request, reply, "COLOUR_SET", OVERRIDE_ROLES);
      if (!w) return reply;
      const reason = request.body.reason.trim();
      if (reason.length < 5 || CONTROL.test(reason)) return reply.code(400).send({ error: { code: "REASON_INVALID", message: "Give a reason of at least 5 characters" } });
      const r = await overrideColour(d.pool, w.c, w.i.via.find((x) => OVERRIDE_ROLES.includes(x))!, w.i.incidentId, request.body.band, reason, request.body.seen);
      if (r === "SCORE_CHANGED") return reply.code(409).send({ error: { code: r, message: "The risk changed meanwhile. Look at it again" } });
      if (r === "LIFE_DANGER") return reply.code(409).send({ error: { code: r, message: "Danger to life is reported, so the colour stays Red. A wrong fact must be corrected first" } });
      if (r === "NO_SCORE") return reply.code(409).send({ error: { code: r, message: "This incident has no score yet" } });
      return { ok: true };
    },
  );

  registerInvestigationRoutes(app, { pool: d.pool, uuid: UUID, idParams: ID_PARAMS, plain: (x) => !CONTROL.test(x), toChange });

  const adminOnly = async (request: FastifyRequest, reply: FastifyReply, action: string, entityType = "score_rules"): Promise<Caller | null> => {
    const c = caller(request);
    if (c.roles.includes("administrator")) return c;
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action, entityType, outcome: "DENIED" });
    deny(reply);
    return null;
  };
  app.get("/api/v1/score-rules", async (request, reply) => ((await adminOnly(request, reply, "SCORE_RULES_VIEW")) ? { versions: await rulesHistory(d.pool) } : reply));

  const whole = { type: "integer", minimum: 0, maximum: 100 };
  const wholes = (names: readonly string[]) => ({ type: "object", additionalProperties: false, required: [...names], properties: Object.fromEntries(names.map((n) => [n, whole])) });
  app.post<{ Body: RuleChange & { basedOn: number; reason: string } }>(
    "/api/v1/score-rules",
    {
      schema: {
        body: {
          type: "object", additionalProperties: false, required: ["basedOn", "weights", "bands", "reason"],
          properties: { basedOn: { type: "integer", minimum: 1 }, weights: wholes(PARTS), bands: wholes(["YELLOW", "ORANGE", "RED"]), reason: { type: "string", maxLength: 300 } },
        },
      },
    },
    async (request, reply) => {
      const c = await adminOnly(request, reply, "SCORE_RULES_SET");
      if (!c) return reply;
      const { basedOn, weights, bands } = request.body;
      const reason = request.body.reason.trim();
      if (reason.length < 5 || CONTROL.test(reason)) return reply.code(400).send({ error: { code: "REASON_INVALID", message: "Give a reason of at least 5 characters" } });
      const r = await saveRules(d.pool, c, basedOn, { weights, bands }, reason);
      if (r === "STALE") return reply.code(409).send({ error: { code: r, message: "Someone changed the rules meanwhile. Look at them again" } });
      if (typeof r === "string") return reply.code(400).send({ error: { code: r, message: r === "WEIGHTS_NOT_100" ? "The weights must add up to 100" : "The colours must start in order: Yellow, Orange, Red" } });
      return reply.code(201).send(r);
    },
  );

  app.get("/api/v1/retention", async (request, reply) => {
    const c = await adminOnly(request, reply, "RETENTION_VIEW", "retention");
    if (!c) return reply;
    await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "RETENTION_VIEW", entityType: "retention", outcome: "ALLOWED" });
    return { versions: await retentionHistory(d.pool) };
  });
  const days = { type: "integer", minimum: LEAST_DAYS, maximum: MOST_DAYS };
  app.post<{ Body: Periods & { basedOn: number; reason: string } }>(
    "/api/v1/retention",
    { schema: { body: { type: "object", additionalProperties: false, required: ["basedOn", "adviceDays", "sightingDays", "reason"], properties: { basedOn: { type: "integer", minimum: 1 }, adviceDays: days, sightingDays: days, reason: { type: "string", maxLength: 300 } } } } },
    async (request, reply) => {
      const c = await adminOnly(request, reply, "RETENTION_SET", "retention");
      if (!c) return reply;
      const { basedOn, adviceDays, sightingDays } = request.body;
      const reason = request.body.reason.trim();
      if (!isReason(reason)) return reply.code(400).send({ error: { code: "REASON_INVALID", message: "Give a reason of at least 5 letters or digits" } });
      const r = await saveRetention(d.pool, c, basedOn, { adviceDays, sightingDays }, reason);
      return r === "STALE" ? reply.code(409).send({ error: { code: r, message: "Someone changed the periods meanwhile. Look at them again" } }) : reply.code(201).send(r);
    },
  );

  // the demo's calls: there is a way to start them only while the simulator stands in for 112
  const simulator = d.demo?.mode === "simulator" ? d.demo : null;
  app.get("/api/v1/demo", async (request, reply) => ((await adminOnly(request, reply, "DEMO_VIEW", "demo")) ? { available: !!simulator, speech: !!simulator && d.speech } : reply));
  app.post<{ Body: { start: "call" | "sighting" | "spoken"; recording?: Recorded } }>(
    "/api/v1/demo",
    { schema: { body: { type: "object", additionalProperties: false, required: ["start"], properties: { start: { enum: ["call", "sighting", "spoken"] }, recording: { enum: [...RECORDED] } }, if: { properties: { start: { const: "spoken" } } }, then: { required: ["recording"] } } } },
    async (request, reply) => {
      const c = await adminOnly(request, reply, "DEMO_START", "demo");
      if (!c) return reply;
      if (!simulator) return reply.code(404).send({ error: { code: "NO_DEMO", message: "Real calls arrive here. No demo can be started" } });
      const { start, recording } = request.body;
      if (start === "spoken" && !d.speech) return reply.code(409).send({ error: { code: "NO_SPEECH", message: "Speech cannot be turned into text here" } });
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "DEMO_START", entityType: "demo", outcome: "ALLOWED", detail: { start, ...(start === "spoken" ? { recording } : {}) } });
      const status = start === "call" ? await startDemo(simulator, "chain-snatching") : start === "spoken" ? await startDemo(simulator, "spoken-call", { recording }) : await startDemo(simulator, "sighting", DEMO_SIGHTING);
      return status === "ok" ? reply.code(201).send({ started: start }) : reply.code(503).send({ error: { code: "DEMO_NOT_STARTED", message: "The simulator did not answer" } });
    },
  );

  app.get("/api/v1/audit/check", async (request, reply) => {
    const c = caller(request);
    if (!c.roles.includes("administrator")) {
      await writeAudit(d.pool, { actorId: c.userId, roles: c.roles, action: "AUDIT_CHECK", entityType: "audit", outcome: "DENIED" });
      return deny(reply);
    }
    const r = await verifyAudit(d.pool);
    // a copy outside the database: rows cut off the end show up as a smaller count or another head
    logInfo("raise112 audit chain checked", { events: r.events, head_hash: r.headHash, first_bad: r.firstBad });
    return { ...r, intact: r.firstBad === null };
  });
}
