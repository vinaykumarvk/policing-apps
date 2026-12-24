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
  suspectLeads?: unknown[];
}

export interface Incident {
  incidentId: string;
  areaPath: string;
  receivedAt: string;
  updatedAt: string;
  isDemo: boolean;
  aiState?: string;
  data: IncidentData;
}

export interface IncidentView extends Incident {
  withheld: string[];
  purposeNeededFor: string[];
  can?: { correct: boolean; note: boolean; nearby?: boolean };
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

async function request<T>(path: string, body?: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      credentials: "same-origin",
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR");
  }
  const json = (await res.json().catch(() => null)) as (T & { error?: { code?: string } }) | null;
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "INTERNAL_ERROR");
  if (json === null) throw new ApiError(502, "INTERNAL_ERROR"); // a page instead of data is a server fault
  return json;
}

export const fetchSession = () => request<Session>("/v1/auth/me");
export const fetchIncidents = async () => (await request<{ incidents: Incident[] }>("/v1/incidents")).incidents;
export const openIncident = (id: string, purpose?: string) =>
  request<IncidentView>(`/v1/incidents/${encodeURIComponent(id)}/view`, purpose ? { purpose } : {});
export const setCategory = (id: string, category: string) => request(`/v1/incidents/${encodeURIComponent(id)}/category`, { category });
export const setFact = (id: string, name: string, action: "confirm" | "remove", value?: string) =>
  request(`/v1/incidents/${encodeURIComponent(id)}/facts`, { name, action, ...(value ? { value } : {}) });
export const addNote = (id: string, text: string) => request(`/v1/incidents/${encodeURIComponent(id)}/notes`, { text });
export const fetchAiState = async (id: string) => (await request<{ aiState: string }>(`/v1/incidents/${encodeURIComponent(id)}/ai-state`)).aiState;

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
  const status = e instanceof ApiError ? e.status : -1;
  return status === 0 ? "error.network" : status === 401 ? "error.session" : status === 404 ? "error.not_found" : "error.server";
}
