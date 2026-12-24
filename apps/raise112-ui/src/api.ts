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

export interface IncidentData {
  category?: string;
  callerPhone?: string;
  transcript?: string;
  callTakerNotes?: string;
  place?: { text: string; latitude?: number; longitude?: number; accuracyM?: number };
  description?: string;
  vehicle?: string;
  weapon?: string;
  safetyWarning?: string;
  suspectLeads?: unknown[];
}

export interface Incident {
  incidentId: string;
  areaPath: string;
  receivedAt: string;
  updatedAt: string;
  isDemo: boolean;
  data: IncidentData;
}

export interface IncidentView extends Incident {
  withheld: string[];
  purposeNeededFor: string[];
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
