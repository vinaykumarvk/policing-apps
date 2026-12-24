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
  params?: Record<string, string | number | boolean>;
}

type Point = { latitude: number; longitude: number };
/** What each source returns in `data`. Anything else a source sends is dropped before it reaches the application. */
export interface SourceData {
  calls112: Point & { category: string; mo?: string[] };
  /** precision "station": the place is only the station's, not where it happened */
  cctns: Partial<Point> & { firNo: string; category: string; precision: "exact" | "station"; stationPath: string; mo?: string[] };
  /** Assumption: crime-pattern records. The department has not yet described this system. */
  techdatum: Point & { category: string; mo: string[]; cases: number };
  offenders: Partial<Point> & {
    personRef: string; name: string; categories: string[]; mo?: string[]; vehicleTypes?: string[]; weapons?: string[];
    custody: "free" | "bail" | "custody" | "unknown"; releasedOn?: string; warrants?: number;
  };
  cameras: Point & { name: string; working: boolean; facingDeg?: number; viewM?: number };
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
  calls112: obj([...PLACE, "category"], { ...point, category: text, mo: texts }),
  cctns: {
    ...obj(["firNo", "category", "precision", "stationPath"], { ...point, firNo: text, category: text, precision: { enum: ["exact", "station"] }, stationPath: text, mo: texts }),
    if: { properties: { precision: { const: "exact" } } },
    then: { required: PLACE },
  },
  techdatum: obj([...PLACE, "category", "mo", "cases"], { ...point, category: text, mo: texts, cases: { type: "integer", minimum: 1 } }),
  offenders: obj(["personRef", "name", "categories", "custody"], {
    ...point, personRef: text, name: text, categories: texts, mo: texts, vehicleTypes: texts, weapons: texts,
    custody: { enum: ["free", "bail", "custody", "unknown"] }, releasedOn: { type: "string", format: "date" }, warrants: { type: "integer", minimum: 0 },
  }),
  cameras: obj([...PLACE, "name", "working"], { ...point, name: text, working: { type: "boolean" }, facingDeg: { type: "number", minimum: 0, maximum: 360 }, viewM: { type: "number", minimum: 0 } }),
  vehicles: obj(["registration"], { ...point, registration: text, type: text, colour: text, seenAt: time, linkedToCrime: { type: "boolean" } }),
  units: obj([...PLACE, "callSign", "type", "status"], { ...point, callSign: text, type: text, status: { enum: ["free", "busy"] }, capabilities: texts }),
};

const ajv = addFormats(new Ajv2020({ strict: true, strictRequired: false, strictTypes: false, removeAdditional: true }) as never) as unknown as Ajv2020;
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

/** timeout: no full answer in time. unavailable: no connection, 5xx or 429. refused: 4xx. malformed: not the contract. */
export type SourceStatus = "ok" | "timeout" | "unavailable" | "refused" | "malformed";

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
  /** per source; default 3000 */
  timeoutMs?: Partial<Record<SourceId, number>>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export const SOURCE_TIMEOUT_MS = 3000;
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024;
/** A record time this far ahead of our clock is an error, not clock drift. */
const FUTURE_MS = 5 * 60 * 1000;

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

export async function askSource<K extends SourceId>(cfg: SourceConfig, source: K, query: SourceQuery): Promise<SourceAnswer<K>> {
  const now = cfg.now ?? (() => new Date());
  const started = performance.now();
  const answer = (status: SourceStatus, records: SourceRecord<K>[] = [], rejected = 0): SourceAnswer<K> => ({
    source, mode: cfg.mode, status, records, rejected, retrievedAt: now().toISOString(), tookMs: Math.round(performance.now() - started),
  });
  const signal = AbortSignal.timeout(cfg.timeoutMs?.[source] ?? SOURCE_TIMEOUT_MS);
  let raw: string | null;
  try {
    // POST: places and vehicle numbers stay out of addresses, which logs and traces record
    const res = await (cfg.fetchImpl ?? fetch)(`${cfg.baseUrl}/sources/${source}/query`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(query),
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return answer(res.status >= 500 || res.status === 429 ? "unavailable" : "refused");
    }
    raw = await readCapped(res);
  } catch {
    return answer(signal.aborted ? "timeout" : "unavailable");
  }
  let body: { source?: unknown; records?: unknown };
  try {
    body = JSON.parse(raw ?? "");
  } catch {
    return answer("malformed");
  }
  if (!body || body.source !== source || !Array.isArray(body.records)) return answer("malformed");
  const latest = now().getTime() + FUTURE_MS;
  const good = body.records.filter((r) => validators[source](r) && Date.parse((r as SourceRecord).recordTime) <= latest) as SourceRecord<K>[];
  const rejected = body.records.length - good.length;
  return answer(good.length === 0 && rejected > 0 ? "malformed" : "ok", good, rejected);
}

/** Asks all at once. `onAnswer` runs as each one lands, so a screen or score need not wait for the slowest. */
export async function askSources(
  cfg: SourceConfig,
  sources: readonly SourceId[],
  query: SourceQuery,
  onAnswer?: (a: SourceAnswer) => void | Promise<void>,
): Promise<SourceAnswer[]> {
  return Promise.all(
    sources.map(async (s) => {
      const a = await askSource(cfg, s, query);
      await onAnswer?.(a);
      return a;
    }),
  );
}
