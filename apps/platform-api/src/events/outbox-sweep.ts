// POST /internal/outbox/sweep (ADR-006 D-P4-4, R-P4-2): Cloud Scheduler triggers one relay sweep. Authenticated only by
// a Google OIDC bearer for INTERNAL_OIDC_AUDIENCE (api-core googleOidcVerifier, as the Pub/Sub push routes) — never by
// a platform session, and never routed to the claims gateway. 401 without / with an invalid bearer; 503
// RELAY_DISABLED when EVENT_TRANSPORT is unset; 200 {published, failed} otherwise.
import { googleOidcVerifier, type PushTokenVerifier, type SweepResult } from "@puda/api-core";

export const OUTBOX_SWEEP_PATH = "/internal/outbox/sweep";

export interface OutboxSweepDeps {
  /** INTERNAL_OIDC_AUDIENCE; empty → always 401 */
  audience: string | null | undefined;
  sweep: () => Promise<SweepResult | null>;
  verifyToken?: PushTokenVerifier;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** The sweep response for POST /internal/outbox/sweep, or null when `request` is any other route. */
export async function handleOutboxSweep(request: Request, deps: OutboxSweepDeps): Promise<Response | null> {
  if (new URL(request.url).pathname !== OUTBOX_SWEEP_PATH) return null;
  if (request.method !== "POST") return json(405, { error: { code: "METHOD_NOT_ALLOWED" } }, { allow: "POST" });
  const auth = request.headers.get("authorization");
  const m = auth ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
  if (!m) return json(401, { error: { code: "OIDC_TOKEN_MISSING", message: "OIDC bearer token required" } }, { "www-authenticate": "Bearer" });
  const audience = (deps.audience ?? "").trim();
  try {
    if (!audience) throw new Error("no audience configured");
    await (deps.verifyToken ?? googleOidcVerifier)(m[1], audience);
  } catch {
    return json(401, { error: { code: "OIDC_TOKEN_INVALID", message: "OIDC token rejected" } }, { "www-authenticate": 'Bearer error="invalid_token"' });
  }
  const r = await deps.sweep();
  if (r === null) return json(503, { error: { code: "RELAY_DISABLED", message: "EVENT_TRANSPORT is not set" } });
  return json(200, r);
}
