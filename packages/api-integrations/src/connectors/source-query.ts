// RAISE-112 sources: one contract for every system asked about an incident, simulator or real (only URL, key and mode
// differ). Input: incident, place, time, category, parameters. Output: records, each with a confidence and a record time.
// ask() never throws and never waits longer than its own limit, so one bad source cannot hold up the others.
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { ConnectorMode } from "./types";

export const SOURCE_IDS = ["calls112", "cctns", "techdatum", "offenders", "cameras", "vehicles", "units"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export interface SourceQuery {
  incidentId: string;
  location: { latitude: number; longitude: number; radiusM: number } | null;
  at: string;
  category: string | null;
  /** with location null: `area`, a station or a unit above it, `since` and `until`, times of the record; records from elsewhere or other times may be left out */
  params?: Record<string, string | number | boolean>;
}

type Point = { latitude: number; longitude: number };
/** What each source returns in `data`. Anything else a source sends is dropped before it reaches the application. */
export interface SourceData {
  /** stationPath: the station whose area the call came from; without it the call counts in no area */
  calls112: Point & { category: string; mo?: string[]; stationPath?: string };
  /** occurredAt: when it happened; the record time is when the FIR was registered. precision "station": the place is only the station's, not where it happened */
  cctns: Partial<Point> & { firNo: string; category: string; precision: "exact" | "station"; stationPath: string; mo?: string[]; occurredAt?: string };
  /** Assumption: crime-pattern records. The department has not yet described this system. */
  techdatum: Point & { category: string; mo: string[]; cases: number };
  offenders: Partial<Point> & {
    personRef: string; name: string; categories: string[]; mo?: string[]; vehicleTypes?: string[]; weapons?: string[];
    custody: "free" | "bail" | "custody" | "unknown"; releasedOn?: string; warrants?: number;
    /** earlier cases by kind of crime */
    cases?: { category: string; count: number }[];
  };
  cameras: Point & { name: string; working: boolean; facingDeg?: number; viewM?: number; kind?: "ordinary" | "junction" | "anpr"; owner?: "government" | "community" | "private" };
  vehicles: Partial<Point> & { registration: string; type?: string; colour?: string; seenAt?: string; linkedToCrime?: boolean };
  units: Point & { callSign: string; type: string; status: "free" | "busy"; capabilities?: string[] };
}

const text = { type: "string", minLength: 1, maxLength: 200 };
const texts = { type: "array", maxItems: 30, items: text };
const lat = { type: "number", minimum: -90, maximum: 90 };
const lng = { type: "number", minimum: -180, maximum: 180 };
const obj = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const point = { latitude: lat, longitude: lng };
const PLACE = ["latitude", "longitude"];
const time = { type: "string", format: "date-time" };

// additionalProperties:false with removeAdditional strips unlisted fields: a source that sends religion, caste, gender or
// community (AC-07-3) cannot get them past this point.
const DATA_SCHEMAS: Record<SourceId, object> = {
  calls112: obj([...PLACE, "category"], { ...point, category: text, mo: texts, stationPath: text }),
  cctns: {
    ...obj(["firNo", "category", "precision", "stationPath"], { ...point, firNo: text, category: text, precision: { enum: ["exact", "station"] }, stationPath: text, mo: texts, occurredAt: time }),
    if: { properties: { precision: { const: "exact" } } },
    then: { required: PLACE },
  },
  techdatum: obj([...PLACE, "category", "mo", "cases"], { ...point, category: text, mo: texts, cases: { type: "integer", minimum: 1 } }),
  offenders: obj(["personRef", "name", "categories", "custody"], {
    ...point, personRef: text, name: text, categories: texts, mo: texts, vehicleTypes: texts, weapons: texts,
    custody: { enum: ["free", "bail", "custody", "unknown"] }, releasedOn: { type: "string", format: "date" }, warrants: { type: "integer", minimum: 0 },
    cases: { type: "array", maxItems: 200, items: obj(["category", "count"], { category: text, count: { type: "integer", minimum: 0 } }) },
  }),
  cameras: obj([...PLACE, "name", "working"], { ...point, name: text, working: { type: "boolean" }, facingDeg: { type: "number", minimum: 0, maximum: 360 }, viewM: { type: "number", minimum: 0 }, kind: { enum: ["ordinary", "junction", "anpr"] }, owner: { enum: ["government", "community", "private"] } }),
  vehicles: obj(["registration"], { ...point, registration: text, type: text, colour: text, seenAt: time, linkedToCrime: { type: "boolean" } }),
  units: obj([...PLACE, "callSign", "type", "status"], { ...point, callSign: text, type: text, status: { enum: ["free", "busy"] }, capabilities: texts }),
};

const ajv = addFormats(new Ajv2020({ strict: true, strictRequired: false, strictTypes: false, removeAdditional: true, useDefaults: true }) as never) as unknown as Ajv2020;
const validators = Object.fromEntries(
  SOURCE_IDS.map((id) => [id, ajv.compile(obj(["id", "recordTime", "confidence", "data"], { id: text, recordTime: time, confidence: { type: "number", minimum: 0, maximum: 1 }, data: DATA_SCHEMAS[id] }))]),
) as Record<SourceId, ReturnType<typeof ajv.compile>>;

export interface SourceRecord<K extends SourceId = SourceId> {
  id: string;
  /** when the source recorded it; with `retrievedAt` and `source` this is the provenance shown to officers */
  recordTime: string;
  confidence: number;
  data: SourceData[K];
}

/** too_big: more than 2 MB; ask for less. timeout: no full answer in time. unavailable: no connection, 5xx or 429. refused: 4xx. malformed: not the contract. */
export type SourceStatus = "ok" | "timeout" | "unavailable" | "refused" | "malformed" | "too_big";

export interface SourceAnswer<K extends SourceId = SourceId> {
  source: K;
  mode: ConnectorMode;
  status: SourceStatus;
  records: SourceRecord<K>[];
  /** records dropped because they broke the contract */
  rejected: number;
  retrievedAt: string;
  tookMs: number;
}

export interface SourceConfig {
  baseUrl: string;
  key: string;
  mode: ConnectorMode;
  /** default 3000 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}
/** Each source has its own address and key, so one real system can stand beside simulated ones and never sees their key. */
export type SourceConfigs = Partial<Record<SourceId, SourceConfig>>;

export const SOURCE_TIMEOUT_MS = 3000;
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024;
/** A record time this far ahead of our clock is an error, not clock drift. */
const FUTURE_MS = 5 * 60 * 1000;

/** Call at start-up. Plain http is only for this machine and for services inside the cluster. */
export function checkSourceConfig(name: string, c: SourceConfig): SourceConfig {
  let url: URL;
  try {
    url = new URL(c.baseUrl);
  } catch {
    throw new Error(`FATAL: ${name}: the address is not a URL`);
  }
  const inside = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".svc.cluster.local");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && inside)) throw new Error(`FATAL: ${name}: the address must use https`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`FATAL: ${name}: the address must not carry a login, query or fragment`);
  if (!c.key) throw new Error(`FATAL: ${name}: the key is missing`);
  if (c.timeoutMs !== undefined && !(Number.isInteger(c.timeoutMs) && c.timeoutMs > 0 && c.timeoutMs <= 60_000)) throw new Error(`FATAL: ${name}: the time limit must be 1 to 60000 ms`);
  return { ...c, baseUrl: c.baseUrl.replace(/\/+$/, "") };
}

async function readCapped(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString("utf8");
    size += value.length;
    if (size > SOURCE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
}

/** One request: a status and the parsed body. Never throws. */
async function exchange(cfg: SourceConfig, path: string, body?: object): Promise<{ status: SourceStatus; body: Record<string, unknown> }> {
  const failed = (status: SourceStatus) => ({ status, body: {} });
  let signal: AbortSignal | undefined;
  let raw: string | null;
  try {
    signal = AbortSignal.timeout(cfg.timeoutMs ?? SOURCE_TIMEOUT_MS);
    const res = await (cfg.fetchImpl ?? fetch)(`${cfg.baseUrl}${path}`, {
      headers: { accept: "application/json", authorization: `Bearer ${cfg.key}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return failed(res.status >= 500 || res.status === 429 ? "unavailable" : "refused");
    }
    raw = await readCapped(res);
  } catch {
    return failed(signal?.aborted ? "timeout" : "unavailable");
  }
  if (raw === null) return failed("too_big");
  try {
    const json: unknown = JSON.parse(raw);
    return json && typeof json === "object" ? { status: "ok", body: json as Record<string, unknown> } : failed("malformed");
  } catch {
    return failed("malformed");
  }
}

export async function askSource<K extends SourceId>(cfg: SourceConfig, source: K, query: SourceQuery): Promise<SourceAnswer<K>> {
  const now = cfg.now ?? (() => new Date());
  const started = performance.now();
  const answer = (status: SourceStatus, records: SourceRecord<K>[] = [], rejected = 0): SourceAnswer<K> => ({
    source, mode: cfg.mode, status, records, rejected, retrievedAt: now().toISOString(), tookMs: Math.round(performance.now() - started),
  });
  // POST: places and vehicle numbers stay out of addresses, which logs and traces record
  const { status, body } = await exchange(cfg, `/sources/${source}/query`, query);
  if (status !== "ok") return answer(status);
  if (body.source !== source || !Array.isArray(body.records)) return answer("malformed");
  const latest = now().getTime() + FUTURE_MS;
  const read = body.records.map(tidy);
  const good = read.filter((r) => validators[source](r) && Date.parse((r as SourceRecord).recordTime) <= latest) as SourceRecord<K>[];
  const rejected = body.records.length - good.length;
  return answer(good.length === 0 && rejected > 0 ? "malformed" : "ok", good, rejected);
}

/**
 * Asks all at once. `onAnswer` runs as each one lands, so a screen or score need not wait for the slowest. A failing or
 * hanging `onAnswer` goes to `onError` and changes nothing for the other sources or for the answers returned here.
 */
export async function askSources(
  cfgs: SourceConfigs,
  sources: readonly SourceId[],
  query: SourceQuery,
  onAnswer?: (a: SourceAnswer) => void | Promise<void>,
  onError?: (source: SourceId, e: unknown) => void,
): Promise<SourceAnswer[]> {
  return Promise.all(
    sources.map(async (s) => {
      const cfg = cfgs[s];
      const a: SourceAnswer = cfg
        ? await askSource(cfg, s, query)
        : { source: s, mode: "simulator", status: "unavailable", records: [], rejected: 0, retrievedAt: new Date().toISOString(), tookMs: 0 };
      void (async () => onAnswer?.(a))().catch((e: unknown) => onError?.(s, e));
      return a;
    }),
  );
}

// ── The 112 call feed ────────────────────────────────────────────────────────
// RAISE-112 reads it and never writes to 112 (NFR-1). Every item is the whole call as 112 knows it at that version.

export interface CallItem {
  seq: number;
  ref: string;
  version: number;
  receivedAt: string;
  channel: string;
  language: string;
  text: string;
  callerPhone?: string;
  /** the category 112 itself gave, if any */
  category?: string;
  notes?: string;
  /** the police station 112 sent the call to */
  stationPath?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
}
export interface CallPage {
  status: SourceStatus;
  /** changes when the feed starts again from 1 */
  epoch: string;
  items: CallItem[];
  nextAfter: number;
  /** calls that could not be read at all */
  rejected: { seq: number | null; ref: string | null }[];
}

const count = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const validCall = ajv.compile(
  obj(["seq", "ref", "version", "receivedAt", "text"], {
    seq: count, ref: text, version: count, receivedAt: time, channel: { ...text, default: "voice" }, language: { ...text, default: "en" }, text: { type: "string", minLength: 1, maxLength: 4000 },
    callerPhone: { type: "string", minLength: 3, maxLength: 20 }, category: text, notes: { type: "string", minLength: 1, maxLength: 2000 },
    stationPath: { type: "string", maxLength: 200, pattern: "^[a-z0-9_]+(\\.[a-z0-9_]+)*$" },
    place: obj(["text"], { text, ...point, accuracyM: { type: "number", minimum: 0 } }),
  }),
);

/** Characters a database cannot store: NUL and halves of a pair. */
const clean = (v: unknown): unknown =>
  typeof v === "string" ? v.replace(/\u0000/g, "").replace(/[\ud800-\udfff]/gu, "\ufffd")
    : Array.isArray(v) ? v.map(clean)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
    : v;

/** Sources send null for "nothing here"; the contract knows only absent fields. */
const withoutNulls = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(withoutNulls) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)])) : v;

/** null, which breaks every contract, when a record is nested too deep to read. */
function tidy(r: unknown): unknown {
  try {
    return withoutNulls(clean(r));
  } catch {
    return null;
  }
}

/** An emergency call is not lost over a bad detail: long text is cut, and an unreadable optional field is left out. */
function readCall(raw: unknown): CallItem | null {
  const c = tidy(raw) as Record<string, unknown> | null;
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  for (const [k, max] of [["text", 4000], ["notes", 2000]] as const) if (typeof c[k] === "string") c[k] = [...(c[k] as string)].slice(0, max).join("");
  for (let i = 0; i < 12; i++) {
    if (validCall(c)) return Date.parse(c.receivedAt as string) >= Date.UTC(2000, 0, 1) ? (c as unknown as CallItem) : null;
    const field = validCall.errors?.[0]?.instancePath.split("/")[1];
    if (!field || ["seq", "ref", "version", "receivedAt", "text"].includes(field)) return null;
    delete c[field];
  }
  return null;
}

/** Starts something made up. Only a simulator is ever asked, never a real system. */
export async function startDemo(cfg: SourceConfig, scenario: "chain-snatching" | "sighting" | "spoken-call", body: object = {}): Promise<SourceStatus> {
  if (cfg.mode !== "simulator") return "refused";
  return (await exchange(cfg, `/scenarios/${scenario}`, body)).status;
}

// ── Spoken calls of the demo ─────────────────────────────────────────────────
// Sound cannot be masked before a cloud service hears it, so only a simulator, whose callers are made up, is ever asked for it.

export type LiveCall = Pick<CallItem, "ref" | "receivedAt" | "callerPhone" | "stationPath" | "place">;

/** Calls that are being spoken, or were a few minutes ago. */
export async function readLiveCalls(cfg: SourceConfig): Promise<{ status: SourceStatus; calls: LiveCall[] }> {
  if (cfg.mode !== "simulator") return { status: "refused", calls: [] };
  const { status, body } = await exchange(cfg, "/live/112");
  if (status !== "ok") return { status, calls: [] };
  if (!Array.isArray(body.calls)) return { status: "malformed", calls: [] };
  // the contract of a call, with the parts that only a written one has filled in
  return { status, calls: body.calls.map((c) => readCall({ ...(c as object), seq: 1, version: 1, text: "-" })).filter((c) => c !== null) };
}

/** The caller's side alone, from `fromMs` to now: 16 bit, 8000 a second. `over`: the caller has hung up and this is the rest. */
export async function readLiveSound(cfg: SourceConfig, ref: string, fromMs: number): Promise<{ status: SourceStatus; sound: Buffer; over: boolean }> {
  const none = { sound: Buffer.alloc(0), over: false };
  if (cfg.mode !== "simulator") return { status: "refused", ...none };
  const { status, body } = await exchange(cfg, `/live/112/${encodeURIComponent(ref)}/caller?fromMs=${fromMs}`);
  if (status !== "ok") return { status, ...none };
  if (typeof body.sound !== "string" || typeof body.over !== "boolean") return { status: "malformed", ...none };
  return { status, sound: Buffer.from(body.sound, "base64"), over: body.over };
}

/** The whole recording with both sides, for an officer to listen to. atMs: how far the call has got; null when it is over. */
export async function readRecording(cfg: SourceConfig, ref: string): Promise<{ status: SourceStatus; wav: string; atMs: number | null }> {
  const none = { wav: "", atMs: null };
  if (cfg.mode !== "simulator") return { status: "refused", ...none };
  const { status, body } = await exchange(cfg, `/live/112/${encodeURIComponent(ref)}/recording`);
  if (status !== "ok") return { status, ...none };
  if (typeof body.wav !== "string" || !(body.atMs === null || typeof body.atMs === "number")) return { status: "malformed", ...none };
  return { status, wav: body.wav, atMs: body.atMs };
}

export async function readCallFeed(cfg: SourceConfig, after: number, limit = 50): Promise<CallPage> {
  const { status, body } = await exchange(cfg, `/feeds/112?after=${after}&limit=${limit}`);
  const none = { epoch: "", items: [], nextAfter: after, rejected: [] };
  if (status !== "ok") return { status, ...none };
  const { epoch, items, nextAfter } = body;
  if (typeof epoch !== "string" || !epoch || !Array.isArray(items) || !Number.isSafeInteger(nextAfter) || (nextAfter as number) < 0) return { status: "malformed", ...none };
  const read = items.map(readCall);
  const id = (i: { seq?: unknown; ref?: unknown } | null) => ({ seq: Number.isSafeInteger(i?.seq) ? (i!.seq as number) : null, ref: typeof i?.ref === "string" ? (clean(i.ref) as string).slice(0, 200) : null });
  return { status, epoch, items: read.filter((i) => i !== null), nextAfter: nextAfter as number, rejected: items.filter((_, n) => read[n] === null).map(id) };
}
