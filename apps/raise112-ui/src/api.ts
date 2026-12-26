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
  /** a spoken call, turned into text. missed: phrases that could not be understood */
  speech?: { state: "LISTENING" | "DONE" | "CUT"; missed: number };
  callTakerNotes?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
  description?: string;
  vehicle?: string;
  weapon?: string;
  direction?: string;
  meet?: { callSign: string; roads: string[]; soonest: string; at: string; changed: boolean };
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
  /** lists only: the newest sighting of a watched vehicle */
  seen?: { registration: string; seenAt: string };
  /** lists only, for roles that may see units: the unit chosen to go. null: none yet */
  unit?: { callSign: string | null; at: string } | null;
  data: IncidentData;
}

export interface IncidentView extends Incident {
  withheld: string[];
  can?: { correct: boolean; note: boolean; sound?: boolean; nearby?: boolean; override?: boolean; leads?: boolean; cameras?: boolean; routes?: boolean; dispatch?: boolean; vehicles?: boolean; watch?: boolean; assign?: Officer["role"][]; investigate?: boolean };
  /** the roles that make this incident visible: they decide which screen it is */
  via?: string[];
  insights?: Insights;
  team?: { userId: string; username: string | null; role: Officer["role"]; at: string }[];
  /** marks of what a search for leads and cameras rests on now */
  about?: { leads: string; cameras: string; routes?: string; patrol?: string };
  watches?: Watch[];
  /** how many sightings there were when this was read */
  sightings?: number;
  /** what dispatchers decided about units, newest first */
  decisions?: Decision[];
}
export interface Decision { adviceId: string; slot: Slot; action: "ACCEPT" | "CHANGE" | "REJECT"; at: string; unitId: string | null; callSign: string | null; suggested: string | null; /** the unit was chosen for another incident later */ movedOn?: boolean }
export interface Officer { userId: string; username: string; role: "first_responder" | "investigating_officer"; seenAt: string }
export type PanelName = "patrol" | "vehicles" | "leads" | "nearby" | "cameras";
export interface Card {
  kind: "DANGER" | "SEEN" | "NO_UNIT" | "UNIT" | "VEHICLE" | "OFFENDERS" | "SIMILAR" | "CAMERAS";
  urgent: boolean;
  values: Record<string, string | number | boolean | string[] | null>;
  source: string;
  at: string;
  open: PanelName;
}
export interface Insights { cards: Card[]; silent: string[]; unweighed?: string[]; unitsUnsure?: boolean; asking: boolean }
/** from the scene */
export type FromScene = { distanceM: number; direction: string } | null;
export interface Watch {
  watchId: string;
  registration: string;
  reason: string;
  role: string;
  since: string;
  until: string;
  failing: boolean;
  /** it is over; kept because of its sightings */
  ended: boolean;
  /** the source has answered at least once */
  checked: boolean;
  sightings: { seenAt: string; confidence: number; from: FromScene; used?: boolean }[];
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

async function request<T>(path: string, body?: object, limitMs = body ? LIMIT_MS.write : LIMIT_MS.read): Promise<T> {
  let res: Response;
  let json: (T & { error?: { code?: string } }) | null;
  try {
    [res, json] = await within(limitMs, async (signal) => {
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
  way: "ROADS" | "STRAIGHT" | null;
  footage: { from: string; to: string };
  source: Asked | null;
  /** the wider question, for cameras on the way out; null: not asked */
  wayStatus: string | null;
  rings: { radiusM: number; cameras: number | null; working: number | null }[];
  cameras: Camera[];
  total: number;
}
export interface Routes {
  about: string;
  asOf: string;
  state: "OK" | "NO_PLACE" | "ROUGH" | "NO_MAP";
  direction: string | null;
  confidence: "LOW" | "MEDIUM";
  because: string[];
  outM: number;
  routes: { rank: string; towards: string; distanceM: number; minutes: number; roads: { name: string; metres: number }[]; stops: { roads: string[]; distanceM: number; soonest: string }[]; line?: { latitude: number; longitude: number }[] }[];
  map: { source: string; asOf: string } | null;
}
export interface Unit {
  id: string;
  callSign: string;
  type: string;
  status: string;
  minutes: number;
  has: string[];
  lacks: string[];
  positionAt: string;
}
export interface Patrol {
  about: string;
  asOf: string;
  adviceId: string;
  state: "OK" | "NO_PLACE" | "ROUGH" | "NO_MAP";
  inexact: boolean;
  accuracyM: number | null;
  source: Asked | null;
  main: Unit | null;
  backup: Unit | null;
  intercept: { unit: Unit; route: string; at: { roads: string[]; distanceM: number; soonest: string }; ahead: boolean } | null;
  units: Unit[];
  total: number;
  outOfDate: number;
  noWay: number;
  farther: number;
  routes: { direction: string | null; confidence: string; because: string[] };
}
export type Slot = "MAIN" | "BACKUP" | "INTERCEPT";
export interface VehicleAsk { plate?: string; last4?: string; colour?: string; type?: string }
export interface Vehicles {
  state: "OK" | "TOO_MANY";
  asked: VehicleAsk;
  source: Asked;
  total: number;
  vehicles: { id: string; registration: string; type: string | null; colour: string | null; linkedToCrime: boolean | null; seenAt: string | null; recordTime: string | null; confidence: number; from: FromScene; /** its sighting was deleted after the period set for that */ removed?: true }[];
}
const of = (id: string, what: string) => `/v1/incidents/${encodeURIComponent(id)}/${what}`;
const way = (direction?: string | null) => (direction === undefined ? {} : { direction });
export const fetchRoutes = (id: string, direction?: string | null) => request<Routes>(of(id, "routes"), way(direction));
export const fetchPatrol = (id: string, direction?: string | null) => request<Patrol>(of(id, "patrol"), way(direction));
export const decidePatrol = (id: string, body: { adviceId: string; slot: Slot; action: "ACCEPT" | "CHANGE" | "REJECT"; unitId?: string }) => request(of(id, "patrol/decisions"), body);
export const fetchVehicles = (id: string, ask: VehicleAsk) => request<Vehicles>(of(id, "vehicles"), ask);
export const startWatch = (id: string, registration: string, reason: string) => request(of(id, "watches"), { registration, reason });
export const endWatch = (id: string, watchId: string) => request(of(id, `watches/${encodeURIComponent(watchId)}/end`), {});
export const markUsed = (id: string, watchId: string, seenAt: string, used: boolean) => request(of(id, `watches/${encodeURIComponent(watchId)}/used`), { seenAt, used });
export const fetchOfficers = async (id: string) => (await request<{ officers: Officer[] }>(of(id, "officers"), {})).officers;
export const setAssigned = (id: string, userId: string, role: Officer["role"], on: boolean) => request(of(id, "assignments"), { userId, role, on });
export const fetchLeads = (id: string, purpose: string) => request<Leads>(`/v1/incidents/${encodeURIComponent(id)}/leads`, { purpose });
/** direction: null when nobody knows; left out, the server uses what the caller said */
export const fetchCameras = (id: string, direction?: string | null) => request<Cameras>(`/v1/incidents/${encodeURIComponent(id)}/cameras`, direction === undefined ? {} : { direction });
export const setCategory = (id: string, category: string) => request(`/v1/incidents/${encodeURIComponent(id)}/category`, { category });
export const setFact = (id: string, name: string, action: "confirm" | "remove", value?: string) =>
  request(`/v1/incidents/${encodeURIComponent(id)}/facts`, { name, action, ...(value ? { value } : {}) });
export const addNote = (id: string, text: string) => request(`/v1/incidents/${encodeURIComponent(id)}/notes`, { text });
export const fetchState = (id: string) => request<{ aiState: string; changedAt: string; sightings?: number }>(`/v1/incidents/${encodeURIComponent(id)}/state`);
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

export const RECORDINGS = ["chain-snatching-te", "followed-hi", "house-fire-en", "loud-music-mixed"] as const;
export type Recording = (typeof RECORDINGS)[number];
export const fetchDemo = () => request<{ available: boolean; speech?: boolean }>("/v1/demo");
export const startDemo = (start: "call" | "sighting" | "spoken", recording?: Recording) => request("/v1/demo", { start, ...(recording ? { recording } : {}) });
/** wav: the recording in base64. atMs: how far the call has got, null when it is over */
export const fetchSound = (id: string) => request<{ wav: string; atMs: number | null }>(`/v1/incidents/${encodeURIComponent(id)}/sound`, {});

export interface RetentionVersion { version: number; adviceDays: number; sightingDays: number; reason: string; by: string; at: string }
export const fetchRetention = async () => (await request<{ versions: RetentionVersion[] }>("/v1/retention")).versions;
export const saveRetention = (body: { basedOn: number; adviceDays: number; sightingDays: number; reason: string }) => request("/v1/retention", body);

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

export type TaskAction = "ACCEPT" | "REJECT" | "DONE" | "REOPEN" | "NOTE";
export interface Task {
  taskId: string;
  kind: "CAMERA" | "VEHICLE" | "ANPR" | "RELEASED" | "DESCRIPTION" | "NEIGHBOURS";
  detail: Record<string, unknown>;
  priority: "HIGH" | "MEDIUM" | "LOW";
  dueAt: string;
  state: "SUGGESTED" | "ACCEPTED" | "REJECTED" | "DONE";
  owner: { userId: string; username: string | null } | null;
  notes: { at: string; role: string | null; text: string }[];
}
/** What the sources said when it was made. No names of suspects: only how many match. */
export interface Pack {
  summary: { category: string | null; receivedAt: string; place: NonNullable<IncidentData["place"]> | null; facts: { name: string; value: string; status: string }[]; methods: string[]; risk: { score: number; band: Band; inUse: Band; confidenceBand: string } | null };
  similar: { items: Nearby["items"]; itemsTotal: number | null } | null;
  leads: { total: number; released: number } | null;
  cameras: { listed: Camera[]; total: number; footage: { from: string; to: string } } | null;
  routes: Pick<Routes, "routes" | "confidence" | "because" | "map"> | null;
  vehicles: (Pick<Vehicles, "asked" | "total" | "vehicles"> & { retrievedAt: string }) | null;
  watches: Watch[];
  missing: { part: string; source: string | null; why: string }[];
}
export const QUESTIONS = ["classification", "score", "leads", "cameras", "vehicle", "drone", "detected"] as const;
export type Question = (typeof QUESTIONS)[number];
export const ANSWERS = ["YES", "PARTLY", "NO", "NOT_USED"] as const;
export type Answer = (typeof ANSWERS)[number];
export interface Investigation {
  pack: { packId: string; auto: boolean; madeAt: string; /** something else is known by now */ stale: boolean; content: Pack } | null;
  making: boolean;
  tasks: Task[];
  evidence: { evidenceId: string; taskId: string | null; name: string; mediaType: string; sizeBytes: number; sha256: string; at: string; by: string | null }[];
  closed: { at: string; role: string; answers: Record<Question, Answer>; note: string | null } | null;
  userId: string;
  /** the last change of the incident that this answer knows */
  asOf: string;
}
export const fetchInvestigation = (id: string) => request<Investigation>(of(id, "investigation"), {});
export const askPack = (id: string) => request(of(id, "pack"), {});
export const changeTask = (id: string, taskId: string, body: { action: TaskAction; seen: Task["state"]; ownerId?: string; note?: string }) => request(of(id, `tasks/${encodeURIComponent(taskId)}`), body);
/** a photo over a slow line takes its time */
const UPLOAD_MS = 120_000;
export const sendEvidence = (id: string, body: { name: string; base64: string; taskId?: string }) => request(of(id, "evidence"), body, UPLOAD_MS);
export const closeIncident = (id: string, answers: Record<Question, Answer>, note: string) => request(of(id, "close"), { answers, ...(note ? { note } : {}) });
/** The file itself. Each opening is recorded. */
export async function openEvidence(id: string, e: Investigation["evidence"][number]): Promise<Blob> {
  const [res, file] = await within(UPLOAD_MS, async (signal) => {
    const r = await fetch(`${API_BASE}${of(id, `evidence/${encodeURIComponent(e.evidenceId)}/open`)}`, { method: "POST", credentials: "same-origin", signal, headers: { "content-type": "application/json" }, body: "{}" });
    return [r, await r.blob()] as const;
  }).catch(() => { throw new ApiError(0, "NETWORK_ERROR"); });
  if (!res.ok) throw new ApiError(res.status, await file.text().then((x) => String(JSON.parse(x).error.code)).catch(() => "INTERNAL_ERROR"));
  // a page or half a file must never be kept as evidence
  if (file.size !== e.sizeBytes || !res.headers.get("content-type")?.startsWith(e.mediaType)) throw new ApiError(502, "INTERNAL_ERROR");
  return file;
}

const BY_CODE: Record<string, string> = { SOUND_UNAVAILABLE: "speech.unavailable", NO_SOUND: "speech.unavailable", ADVICE_OLD: "error.advice_old", ADVICE_UNKNOWN: "error.advice_old", ADVICE_CHANGED: "patrol.changed", ALREADY_DECIDED: "error.decided", UNIT_TAKEN: "error.unit_taken", UNIT_UNKNOWN: "error.advice_old", PLATE_INVALID: "error.plate", WATCHED: "error.watched", TOO_MANY_WATCHES: "error.watches", NOT_WATCHED: "error.not_watched", OFFICER_UNKNOWN: "error.officer", ASSIGNED: "error.assigned", NOT_ASSIGNED: "error.assigned", MAKING: "pack.making", TASK_CHANGED: "error.assigned", TASK_UNKNOWN: "error.assigned", OWNER_UNKNOWN: "error.officer", FILE_INVALID: "error.file_broken", FILE_TOO_BIG: "error.file_big", FILE_TYPE: "error.file_type", FILE_KNOWN: "error.file_known", TOO_MANY_FILES: "error.file_many", CLOSED: "error.closed", TASKS_OPEN: "error.tasks_open", NOTE_NEEDED: "error.note", HAS_TASKS: "error.has_tasks", EVIDENCE_UNKNOWN: "error.file_gone" };
export function errorKey(e: unknown): string {
  if (e instanceof ApiError && Object.hasOwn(BY_CODE, e.code)) return BY_CODE[e.code];
  if (e instanceof ApiError && e.code === "PERIOD_INVALID") return "error.period";
  if (e instanceof ApiError && e.code === "NO_SIGHTING") return "error.no_sighting";
  if (e instanceof ApiError && e.code === "DEMO_NOT_STARTED") return "demo.failed";
  if (e instanceof ApiError && e.code === "STALE") return "error.stale";
  if (e instanceof ApiError && e.code === "SCORE_CHANGED") return "error.score_changed";
  if (e instanceof ApiError && e.code === "LIFE_DANGER") return "score.locked";
  if (e instanceof ApiError && e.code === "PURPOSE_INVALID") return "error.purpose";
  if (e instanceof ApiError && e.status === 403) return "error.forbidden";
  if (e instanceof ApiError && e.status === 429) return "error.too_many";
  const status = e instanceof ApiError ? e.status : -1;
  return status === 0 ? "error.network" : status === 401 ? "error.session" : status === 404 ? "error.not_found" : "error.server";
}

export interface MapFilter { hours: number; area?: string; category?: string; bands?: Band[] }
type At = { latitude: number; longitude: number };
export interface CommandMap {
  at: string;
  areas: string[];
  incidents: { incidentId: string; areaPath: string; receivedAt: string; category?: string; place?: IncidentData["place"]; band: Band | null; state: "NO_UNIT" | "UNIT" | "CLOSED"; unit: string | null; isDemo: boolean }[];
  /** of the area, kind and period, whichever colours are chosen; NONE: not scored yet */
  counts: Record<Band | "NONE", number>;
  /** left out by the chosen kind, because theirs is not known yet */
  withoutKind: number;
  more: boolean;
  /** left: incidents too far from the others, around which nobody asked */
  around: null | {
    left: number;
    units: { status: string; rejected: number; outOfDate: number; list: ({ id: string; callSign: string; type: string; free: boolean; recordTime: string } & At)[] };
    cameras: { status: string; rejected: number; total: number; working: number; list: ({ id: string; name: string; working: boolean; anpr: boolean } & At)[] };
  };
  readings: ({ incidentId: string; registration: string; seenAt: string } & At)[];
}
/** percent: null when there were too few before for a percentage to mean anything */
export interface Level { recent: number; earlier: number; usual: number; percent: number | null }
export interface Hotspot extends At {
  radiusM: number;
  roads: string[];
  strength: "CLEAR" | "EARLY";
  calls: Level | null;
  firs: Level | null;
  signals: (Level & { source: "calls" | "firs"; kind: "ALL" | "WOMEN" | "SUSPICIOUS" | "MO"; mo?: string })[];
  categories: { category: string; calls: number; firs: number }[];
  suggest: ("PATROL" | "CAMERAS" | "VEHICLE_CHECK")[];
}
export interface Hotspots {
  at: string;
  sources: { source: "calls112" | "cctns"; status: string; rejected: number; counted: number; unplaced: number; pastDays: number }[];
  hotspots: Hotspot[];
}
export interface RoadLines { box: [number, number, number, number] | null; asOf: string | null; lines: number[][] }
export const fetchCommandMap = (f: MapFilter) => request<CommandMap>("/v1/command/map", f);
export const fetchHotspots = (area?: string) => request<Hotspots>("/v1/command/hotspots", area ? { area } : {});
export const fetchRoads = () => request<RoadLines>("/v1/command/roads");
/** Names of the police units under a posting, from the platform's own list (its session, not ours). */
export async function fetchAreaNames(scope: string[]): Promise<Map<string, { en: string; te: string }>> {
  const all = await Promise.all(scope.slice(0, 5).map(async (under) => {
    const r = await fetch(`/api/v1/platform/hierarchy/nodes?under=${encodeURIComponent(under)}&limit=200`, { credentials: "same-origin" });
    if (!r.ok) throw new ApiError(r.status, "NAMES");
    return ((await r.json()) as { nodes: { path: string; nameEn: string; nameTe?: string | null }[] }).nodes;
  }));
  return new Map(all.flat().map((n) => [n.path, { en: n.nameEn, te: n.nameTe || n.nameEn }]));
}
