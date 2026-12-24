// Same-origin API client. The access token stays in an HttpOnly cookie; platform-session refreshes it once when it expires
// and sends a signed-out officer to the platform's sign-in.
import { installPlatformFetch, platformLogout, type PlatformSessionConfig } from "../../../packages/shared/src/platform-session";

export const API_BASE = "/api/raise112";
const session: PlatformSessionConfig = { audience: "raise112", platformWebUrl: "", platformApiUrl: "" };

export interface Session {
  userId: string;
  username?: string;
  roles: string[];
  scope: string[];
}

export interface Fact {
  name: string;
  value: string;
  quote: string | null;
  origin: string;
  status: "STATED" | "CONFIRMED" | "REMOVED";
}

export const BANDS = ["RED", "ORANGE", "YELLOW", "GREEN"] as const;
export type Band = (typeof BANDS)[number];
export interface Risk {
  band: Band;
  safetyRule: string | null;
  /** set when an officer chose the colour: what the rules say */
  calculated: Band | null;
  confidenceBand: string;
}
export interface Score {
  score: number;
  /** calculated; inUse is the colour officers work with */
  band: Band;
  inUse: Band;
  sum: number;
  parts: { part: string; level: string | null; points: number; max: number }[];
  /** the dangers behind this score */
  safety: string[];
  floor: { id: string; band: Band; facts: string[]; raised: boolean } | null;
  confidence: number;
  confidenceBand: string;
  ruleVersion: number;
  at: string;
  asking: boolean;
  sources: { source: string; status: string; answeredAt: string | null }[];
  override: { band: Band; reason: string; role: string; at: string; lapsed: boolean } | null;
}

export interface IncidentData {
  category?: string;
  callerPhone?: string;
  transcript?: string;
  callTakerNotes?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
  description?: string;
  vehicle?: string;
  weapon?: string;
  safetyWarning?: string[];
  classification?: {
    category: string;
    origin: string;
    confidence: number | null;
    second: { category: string; confidence: number } | null;
    suggested: { category: string; confidence: number | null } | null;
  };
  facts?: Fact[];
  timeline?: { at: string; kind: string; role: string | null; body: Record<string, unknown> }[];
  risk?: Risk;
  score?: Score;
}

export interface Incident {
  incidentId: string;
  areaPath: string;
  receivedAt: string;
  updatedAt: string;
  changedAt?: string;
  isDemo: boolean;
  aiState?: string;
  data: IncidentData;
}

export interface IncidentView extends Incident {
  withheld: string[];
  can?: { correct: boolean; note: boolean; nearby?: boolean; override?: boolean; leads?: boolean; cameras?: boolean };
  /** marks of what a search for leads and cameras rests on now */
  about?: { leads: string; cameras: string };
}

/** status 0: no answer from the network */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function installApiFetch(): void {
  installPlatformFetch(session, (url) => url.origin === window.location.origin && url.pathname.startsWith(`${API_BASE}/`));
}

export const signOut = () => platformLogout(session);

/** A request that never answers must count as failed: live updates wait for it. Also covers a stuck token refresh. */
const LIMIT_MS = { read: 8000, write: 20_000 };
function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("no answer in time"));
      stop.abort();
    }, ms);
  });
  return Promise.race([run(stop.signal), late]).finally(() => clearTimeout(timer));
}

async function request<T>(path: string, body?: object): Promise<T> {
  let res: Response;
  let json: (T & { error?: { code?: string } }) | null;
  try {
    [res, json] = await within(body ? LIMIT_MS.write : LIMIT_MS.read, async (signal) => {
      const r = await fetch(`${API_BASE}${path}`, {
        credentials: "same-origin",
        signal,
        headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      return [r, (await r.json().catch((e: unknown) => { if (signal.aborted) throw e; return null; })) as typeof json];
    });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR");
  }
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "INTERNAL_ERROR");
  if (json === null) throw new ApiError(502, "INTERNAL_ERROR"); // a page instead of data is a server fault
  return json;
}

export const fetchSession = () => request<Session>("/v1/auth/me");
export const fetchIncidents = async () => (await request<{ incidents: Incident[] }>("/v1/incidents")).incidents;
export const openIncident = (id: string) => request<IncidentView>(`/v1/incidents/${encodeURIComponent(id)}/view`, {});

export interface Asked {
  status: string;
  rejected: number;
  retrievedAt: string;
}
export interface Lead {
  personRef: string;
  name: string;
  points: number;
  reasons: { part: string; points: number; max: number; value: string }[];
  differs: { part: string; value: string }[];
  context: { custody: string; releasedOn: string | null; daysSinceRelease: number | null; warrants: number };
  recordTime: string;
  confidence: number;
}
export interface Leads {
  about: string;
  /** changedAt of the incident it was made from */
  asOf: string;
  state: "OK" | "NO_PLACE" | "ROUGH" | "TOO_LITTLE";
  basis: Record<"category" | "method" | "vehicle" | "weapon", string | null>;
  askedM: number;
  source: Asked | null;
  leads: Lead[];
  total: number;
  inCustody: number;
}
export const DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export interface Camera {
  id: string;
  name: string;
  distanceM: number;
  where: string;
  working: boolean;
  points: number;
  reasons: { part: string; points: number; max: number; value: string }[];
  owner: string | null;
  checkedAt: string;
}
export interface Cameras {
  about: string;
  /** changedAt of the incident it was made from */
  asOf: string;
  state: "OK" | "NO_PLACE" | "ROUGH";
  accuracyM: number | null;
  direction: string | null;
  footage: { from: string; to: string };
  source: Asked | null;
  rings: { radiusM: number; cameras: number | null; working: number | null }[];
  cameras: Camera[];
  total: number;
}
export const fetchLeads = (id: string, purpose: string) => request<Leads>(`/v1/incidents/${encodeURIComponent(id)}/leads`, { purpose });
/** direction: null when nobody knows; left out, the server uses what the caller said */
export const fetchCameras = (id: string, direction?: string | null) => request<Cameras>(`/v1/incidents/${encodeURIComponent(id)}/cameras`, direction === undefined ? {} : { direction });
export const setCategory = (id: string, category: string) => request(`/v1/incidents/${encodeURIComponent(id)}/category`, { category });
export const setFact = (id: string, name: string, action: "confirm" | "remove", value?: string) =>
  request(`/v1/incidents/${encodeURIComponent(id)}/facts`, { name, action, ...(value ? { value } : {}) });
export const addNote = (id: string, text: string) => request(`/v1/incidents/${encodeURIComponent(id)}/notes`, { text });
export const fetchState = (id: string) => request<{ aiState: string; changedAt: string }>(`/v1/incidents/${encodeURIComponent(id)}/state`);
export const fetchChanges = async () => (await request<{ mark: string }>("/v1/changes")).mark;
export interface Seen {
  band: Band;
  inUse: Band;
  safety: string[];
}
/** `seen`: what the officer was looking at. The server refuses when the danger has changed since. */
export const setColour = (id: string, band: Band | null, reason: string, seen: Seen) => request(`/v1/incidents/${encodeURIComponent(id)}/colour`, { band, reason, seen });
export interface RuleVersion {
  version: number;
  weights: Record<string, number>;
  bands: Record<string, number>;
  reason: string;
  by: string;
  at: string;
}
export const fetchRules = async () => (await request<{ versions: RuleVersion[] }>("/v1/score-rules")).versions;
export const saveRules = (body: { basedOn: number; weights: Record<string, number>; bands: Record<string, number>; reason: string }) => request("/v1/score-rules", body);

export type RepeatKind = "place" | "hour" | "weekday" | "season" | "festival";
export interface Repeats {
  found: Repeat[];
  checked: RepeatKind[];
}
export interface Repeat {
  kind: RepeatKind;
  value: string;
  count: number;
  of: number;
  expected: number;
}
/** null: not known, which is not the same as none */
export interface Nearby {
  place: { use: "EXACT" | "ROUGH" | "NONE"; accuracyM: number | null };
  filter: { radiusM: number; from: string; to: string; category: string | null; mo: string | null };
  askedM: number;
  sources: { source: string; status: string; rejected: number; retrievedAt: string }[];
  rings: { radiusM: number; calls: number | null; firs: number | null; hotspots: number | null; cameras: number | null; units: number | null }[];
  periods: { days: number; calls: number | null; firs: number | null }[];
  stationOnly: { total: number; stations: { stationPath: string; count: number }[] } | null;
  unitsOutOfDate: number | null;
  items: { kind: "call" | "fir"; id: string; firNo?: string; category: string; at: string; timeOf: "event" | "record"; distanceM: number; mo: string[] }[];
  itemsTotal: number | null;
  mos: { mo: string; count: number }[];
  repeats: { calls: Repeats | null; firs: Repeats | null; festivalsListed: boolean };
}
export interface NearbyAsk {
  radiusM?: number;
  days?: number;
  from?: string;
  to?: string;
  category?: string | null;
  mo?: string;
}
export const fetchNearby = (id: string, ask: NearbyAsk) => request<Nearby>(`/v1/incidents/${encodeURIComponent(id)}/nearby`, ask);

export function errorKey(e: unknown): string {
  if (e instanceof ApiError && e.code === "PERIOD_INVALID") return "error.period";
  if (e instanceof ApiError && e.code === "STALE") return "error.stale";
  if (e instanceof ApiError && e.code === "SCORE_CHANGED") return "error.score_changed";
  if (e instanceof ApiError && e.code === "LIFE_DANGER") return "score.locked";
  if (e instanceof ApiError && e.code === "PURPOSE_INVALID") return "error.purpose";
  if (e instanceof ApiError && e.status === 403) return "error.forbidden";
  if (e instanceof ApiError && e.status === 429) return "error.too_many";
  const status = e instanceof ApiError ? e.status : -1;
  return status === 0 ? "error.network" : status === 401 ? "error.session" : status === 404 ? "error.not_found" : "error.server";
}
