// Plays every source system RAISE-112 asks, plus the 112 call feed, and can play each one slow, down or broken.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { buildCity, metresBetween, SCENE, type Rec } from "./data";
import { callerFrom, lengthMs, RECORDINGS, readWav } from "./recordings";

export const FAULTS = ["none", "slow", "down", "refused", "malformed", "bad_records"] as const;
type Fault = (typeof FAULTS)[number];

interface Query {
  location: { latitude: number; longitude: number; radiusM: number } | null;
  at: string;
  category: string | null;
  params?: { area?: string; since?: string; until?: string; plate?: string; last4?: string; colour?: string; type?: string };
}
interface Call {
  ref: string;
  version: number;
  receivedAt: string;
  channel: string;
  language: string;
  text: string;
  callerPhone?: string;
  category?: string;
  notes?: string;
  stationPath?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const str = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const CALL_SCHEMA = {
  type: "object", additionalProperties: false, required: ["ref", "version", "text"],
  properties: {
    ref: str(60), version: { type: "integer", minimum: 1 }, channel: { ...str(20), default: "voice" }, language: { ...str(10), default: "en" }, text: str(4000), callerPhone: str(20),
    category: str(60), notes: str(2000), stationPath: { ...str(200), pattern: "^[a-z0-9_]+(\\.[a-z0-9_]+)*$" },
    place: { type: "object", additionalProperties: false, required: ["text"], properties: { text: str(200), latitude: { type: "number" }, longitude: { type: "number" }, accuracyM: { type: "number", minimum: 0 } } },
  },
};
const QUERY_SCHEMA = {
  type: "object", required: ["incidentId", "at"],
  properties: {
    incidentId: str(80), at: { type: "string", format: "date-time" }, category: { type: ["string", "null"], maxLength: 60 },
    location: { type: ["object", "null"], required: ["latitude", "longitude", "radiusM"], properties: { latitude: { type: "number" }, longitude: { type: "number" }, radiusM: { type: "number", minimum: 1, maximum: 50_000 } } },
    params: { type: "object", properties: Object.fromEntries(["plate", "last4", "colour", "type"].map((k) => [k, str(20)])) },
  },
};

/** "TS09 ?? 4587": ? stands for one unknown character. */
export function plateMatches(pattern: string, registration: string): boolean {
  const p = pattern.toUpperCase().replace(/[^A-Z0-9?]/g, "");
  return p.length === registration.length && [...p].every((c, i) => c === "?" || c === registration[i]);
}

export function buildSimulator(o: { key: string; seed?: number; now?: () => Date; logger?: boolean }): FastifyInstance {
  if (o.key.length < 32) throw new Error("FATAL: RAISE112_SIM_KEY must have at least 32 characters");
  const now = o.now ?? (() => new Date());
  const city = buildCity(o.seed);
  const started = now().getTime(); // a vehicle was seen at one moment, and that moment does not move on
  const faults = new Map<string, { fault: Fault; delayMs: number }>();
  // A restart empties the feed. A reader that sees a new epoch starts again from 0.
  const epoch = randomUUID();
  const feed: (Call & { seq: number })[] = [];
  const addCall = (c: Omit<Call, "receivedAt">) => {
    const same = feed.find((i) => i.ref === c.ref && i.version === c.version);
    if (same) return same; // a repeated send is not a new call
    const item = { seq: feed.length + 1, receivedAt: now().toISOString(), ...c };
    feed.push(item);
    return item;
  };
  const expected = digest(`Bearer ${o.key}`);
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 64 * 1024 });

  app.get("/health", async () => ({ status: "ok" }));
  app.addHook("onRequest", async (req, reply) => {
    if (req.routeOptions.url === "/health") return;
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) return reply.code(401).send({ error: "UNAUTHORIZED" });
  });

  const render = (r: Rec) => {
    const data = { ...r.data };
    // "@21" = 21 days ago, as a date in India
    if (typeof data.releasedOn === "string") data.releasedOn = new Date(now().getTime() + 5.5 * 3_600_000 - Number(data.releasedOn.slice(1)) * 86_400_000).toISOString().slice(0, 10);
    const recordTime = new Date(r.id.startsWith("VEH") ? (r.seenMs ?? started - r.ageMs) : now().getTime() - r.ageMs).toISOString();
    if (r.afterMs !== undefined) data.occurredAt = new Date(now().getTime() - r.ageMs - r.afterMs).toISOString();
    return { id: r.id, recordTime, confidence: r.confidence, data: r.id.startsWith("VEH") ? { ...data, seenAt: recordTime } : data };
  };

  app.post<{ Params: { source: string }; Body: Query }>("/sources/:source/query", { schema: { body: QUERY_SCHEMA } }, async (req, reply) => {
    const { source } = req.params;
    const all = Object.hasOwn(city, source) ? city[source] : null;
    if (!all) return reply.code(404).send({ error: "UNKNOWN_SOURCE" });
    const f = faults.get(source);
    if (f?.fault === "slow") await new Promise((r) => setTimeout(r, f.delayMs));
    if (f?.fault === "down") return reply.code(503).send({ error: "UNAVAILABLE" });
    if (f?.fault === "refused") return reply.code(403).send({ error: "FORBIDDEN" });
    if (f?.fault === "malformed") return reply.type("text/html").send("<html>Maintenance</html>");
    const { location, params = {} } = req.body;
    const byPlate = params.plate ?? params.last4;
    const found = all.filter(({ data, ageMs }) => {
      if (source === "vehicles" && byPlate) {
        const reg = String(data.registration);
        return (!params.plate || plateMatches(params.plate, reg)) && (!params.last4 || reg.endsWith(params.last4)) && (!params.colour || data.colour === params.colour) && (!params.type || data.type === params.type);
      }
      // no place but an area: everything of the stations in it
      if (!location && params.area) return `${String(data.stationPath)}.`.startsWith(`${params.area}.`) && (!params.since || now().getTime() - ageMs >= Date.parse(params.since)) && (!params.until || now().getTime() - ageMs < Date.parse(params.until));
      return !!location && metresBetween(location, data as typeof SCENE) <= location.radiusM;
    });
    const records: unknown[] = found.map(render);
    if (f?.fault === "bad_records") records.splice(0, 1, { id: "BAD", recordTime: "yesterday", confidence: 7, data: {} });
    return { source, records };
  });

  app.get<{ Querystring: { after: number; limit: number } }>(
    "/feeds/112",
    { schema: { querystring: { type: "object", properties: { after: { type: "integer", minimum: 0, default: 0 }, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } } } } },
    async (req) => {
      const items = feed.slice(req.query.after, req.query.after + req.query.limit);
      return { epoch, items, nextAfter: req.query.after + items.length };
    },
  );
  app.post<{ Body: Omit<Call, "receivedAt"> }>("/feeds/112", { schema: { body: CALL_SCHEMA } }, async (req, reply) => reply.code(201).send(addCall(req.body)));
  app.post("/scenarios/chain-snatching", async (_req, reply) =>
    reply.code(201).send(
      addCall({
        ref: `DEMO-${randomUUID().slice(0, 8)}`, version: 1, channel: "voice", language: "en", callerPhone: "+91 00000 00112",
        text: "Two men on a black motorcycle pulled my gold chain and went towards the flyover. The number ended with 4587. One of them had a knife.",
        place: { text: "Demo Market, gate 2", ...SCENE, accuracyM: 40 }, stationPath: "ts.com_demo.zon_1.sdv_11.ps_01",
      }),
    ),
  );

  // A spoken call: the recording plays from now on, and whoever listens hears only what has been said so far.
  const spoken: { ref: string; recording: string; startedMs: number }[] = [];
  const spokenCall = (ref: string) => spoken.find((s) => s.ref === ref);
  app.post<{ Body: { recording: string } }>(
    "/scenarios/spoken-call",
    { schema: { body: { type: "object", additionalProperties: false, required: ["recording"], properties: { recording: { enum: Object.keys(RECORDINGS) } } } } },
    async (req, reply) => {
      const call = { ref: `DEMO-${randomUUID().slice(0, 8)}`, recording: req.body.recording, startedMs: now().getTime() };
      spoken.push(call);
      if (spoken.length > 200) spoken.shift(); // this runs for weeks
      return reply.code(201).send({ ref: call.ref });
    },
  );
  app.get("/live/112", async () => ({
    calls: spoken.filter((s) => now().getTime() - s.startedMs < 10 * 60_000).map((s) => ({ ref: s.ref, receivedAt: new Date(s.startedMs).toISOString(), callerPhone: "+91 00000 00112", place: RECORDINGS[s.recording].place, stationPath: RECORDINGS[s.recording].stationPath })),
  }));
  app.get<{ Params: { ref: string }; Querystring: { fromMs: number } }>(
    "/live/112/:ref/caller",
    { schema: { querystring: { type: "object", required: ["fromMs"], properties: { fromMs: { type: "integer", minimum: 0 } } } } },
    async (req, reply) => {
      const s = spokenCall(req.params.ref);
      if (!s) return reply.code(404).send({ error: "UNKNOWN_CALL" });
      const wav = readWav(s.recording);
      const at = now().getTime() - s.startedMs;
      return { sound: callerFrom(wav, req.query.fromMs, at).toString("base64"), over: at >= lengthMs(wav) };
    },
  );
  app.get<{ Params: { ref: string } }>("/live/112/:ref/recording", async (req, reply) => {
    const s = spokenCall(req.params.ref);
    if (!s) return reply.code(404).send({ error: "UNKNOWN_CALL" });
    const wav = readWav(s.recording);
    const at = now().getTime() - s.startedMs;
    return { wav: wav.toString("base64"), atMs: at < lengthMs(wav) ? at : null };
  });

  // A camera reads a number plate: the vehicle's record moves there, seen now.
  app.post<{ Body: { registration: string; latitude: number; longitude: number } }>(
    "/scenarios/sighting",
    { schema: { body: { type: "object", additionalProperties: false, required: ["registration", "latitude", "longitude"], properties: { registration: str(20), latitude: { type: "number" }, longitude: { type: "number" } } } } },
    async (req, reply) => {
      const v = city.vehicles.find((x) => x.data.registration === req.body.registration);
      if (!v) return reply.code(404).send({ error: "UNKNOWN_VEHICLE" });
      Object.assign(v.data, { latitude: req.body.latitude, longitude: req.body.longitude });
      v.seenMs = now().getTime();
      return reply.code(201).send({ registration: req.body.registration, seenAt: new Date(v.seenMs).toISOString() });
    },
  );

  app.put<{ Params: { source: string }; Body: { fault: Fault; delayMs: number } }>(
    "/faults/:source",
    { schema: { body: { type: "object", required: ["fault"], properties: { fault: { enum: [...FAULTS] }, delayMs: { type: "integer", minimum: 0, maximum: 60_000, default: 10_000 } } } } },
    async (req, reply) => {
      if (!Object.hasOwn(city, req.params.source)) return reply.code(404).send({ error: "UNKNOWN_SOURCE" });
      faults.set(req.params.source, req.body);
      return { source: req.params.source, ...req.body };
    },
  );
  return app;
}
