// ADR-006 D-P7-5 (p7-contract.md section 5): service-to-service auth on Cloud Run.
//
// Receiving side: createInternalCallerGuard(opts) is a Fastify preHandler / onRequest hook. A route declares its allowed
// caller deployables (`callers`); the guard admits a request only when X-Serverless-Authorization carries a Google ID
// token for `audience` whose verified email is INTERNAL_CALLER_EMAILS[c] for one of those callers. Cloud Run strips the
// ID token from X-Serverless-Authorization after its own IAM check and leaves Authorization alone, so the on-behalf-of
// user token of a delegated command stays in Authorization; this guard never reads or changes Authorization.
// Enforced only when INTERNAL_CALLER_AUTH=required (the cloud overlay): local runs, CI and the one-URL stack pass.
// The Pub/Sub push and outbox sweep routes keep their own INTERNAL_OIDC_ALLOWED_EMAILS check (events/pubsub-push.ts).
//
// Calling side: createGoogleIdTokenProvider() mints ID tokens from the metadata server (google-auth-library
// getIdTokenClient, which caches each token until shortly before expiry); internalCallerHeaders() adds
// X-Serverless-Authorization when INTERNAL_CALLER_AUTH=required.
import type { FastifyReply, FastifyRequest } from "fastify";
import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { looksLikeDelegationToken } from "@policing-platform/authz";
import type { PushTokenVerifier } from "../events/pubsub-push";

export const INTERNAL_CALLER_HEADER = "x-serverless-authorization";
export const INTERNAL_CALLER_AUTH_REQUIRED = "required";

export type InternalCallerErrorCode = "INTERNAL_CALLER_TOKEN_MISSING" | "INTERNAL_CALLER_TOKEN_INVALID" | "INTERNAL_CALLER_FORBIDDEN";

export interface InternalCallerGuardOptions {
  /** Allowed caller deployables (keys of INTERNAL_CALLER_EMAILS), e.g. ["kavach-api"]. */
  callers: string[];
  /** Expected `aud` of the ID token; default env.INTERNAL_CALLER_AUDIENCE. */
  audience?: string;
  /** Resolves with the token claims; default: Google ID token verification (signature, expiry, aud). */
  verifyToken?: PushTokenVerifier;
  /** Default process.env (read per request). */
  env?: NodeJS.ProcessEnv;
  /** Which requests are guarded; default every request. */
  when?: (request: FastifyRequest) => boolean;
}

/** True when the deployment enforces internal caller auth (INTERNAL_CALLER_AUTH=required). */
export function internalCallerAuthRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTERNAL_CALLER_AUTH === INTERNAL_CALLER_AUTH_REQUIRED;
}

/**
 * INTERNAL_CALLER_EMAILS: a JSON object mapping caller deployable to its service account email. A missing, unparsable
 * or non-object value yields an empty map, so every caller is denied (fail closed).
 */
export function internalCallerEmails(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const raw = env.INTERNAL_CALLER_EMAILS;
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim().toLowerCase();
  }
  return out;
}

/** Throws unless the claims carry email_verified true and an email mapped to one of `callers`. */
export function assertInternalCaller(claims: Record<string, unknown>, callers: readonly string[], emails: Record<string, string>): string {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (claims.email_verified !== true || !email) throw new Error("caller email not verified");
  const hit = callers.find((c) => Object.prototype.hasOwnProperty.call(emails, c) && emails[c] === email);
  if (!hit) throw new Error("caller not allowed");
  return hit;
}

let verifierClient: OAuth2Client | undefined;

/** Google ID token verification only (signature, expiry, aud = audience); the caller check is the guard's. */
export const googleIdTokenVerifier: PushTokenVerifier = async (token, audience) => {
  verifierClient ??= new OAuth2Client();
  const ticket = await verifierClient.verifyIdToken({ idToken: token, audience });
  const claims = ticket.getPayload();
  if (!claims) throw new Error("ID token has no payload");
  return claims as unknown as Record<string, unknown>;
};

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function deny(reply: FastifyReply, status: 401 | 403, code: InternalCallerErrorCode, message: string): FastifyReply {
  if (status === 401) reply.header("WWW-Authenticate", code === "INTERNAL_CALLER_TOKEN_INVALID" ? 'Bearer error="invalid_token"' : "Bearer");
  return reply.code(status).send({ error: { code, message } });
}

/**
 * Fastify hook admitting only the listed caller deployables (contract section 5). Not enforced unless
 * INTERNAL_CALLER_AUTH=required, and only for requests where `when(request)` is true. 401
 * INTERNAL_CALLER_TOKEN_MISSING / _INVALID, 403 INTERNAL_CALLER_FORBIDDEN; Authorization is never read or changed.
 */
export function createInternalCallerGuard(opts: InternalCallerGuardOptions) {
  const callers = [...opts.callers];
  const verify = opts.verifyToken ?? googleIdTokenVerifier;
  return async function internalCallerGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const env = opts.env ?? process.env;
    if (!internalCallerAuthRequired(env)) return;
    if (opts.when && !opts.when(request)) return;
    const raw = headerValue(request.headers[INTERNAL_CALLER_HEADER]);
    const m = typeof raw === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(raw) : null;
    if (!m) {
      await deny(reply, 401, "INTERNAL_CALLER_TOKEN_MISSING", "X-Serverless-Authorization bearer ID token required");
      return;
    }
    const audience = opts.audience ?? env.INTERNAL_CALLER_AUDIENCE ?? "";
    let claims: Record<string, unknown>;
    try {
      if (!audience) throw new Error("INTERNAL_CALLER_AUDIENCE is not set");
      claims = await verify(m[1], audience);
    } catch {
      await deny(reply, 401, "INTERNAL_CALLER_TOKEN_INVALID", "ID token rejected");
      return;
    }
    try {
      assertInternalCaller(claims, callers, internalCallerEmails(env));
    } catch {
      await deny(reply, 403, "INTERNAL_CALLER_FORBIDDEN", "Caller is not allowed on this route");
      return;
    }
  };
}

/**
 * `when` predicate for the FR-012 delegated commands: a request on `prefix` (the path itself or below it) whose
 * Authorization bearer is a platform delegation token (judged without verification, routing only). An officer's own
 * request (platform access token or cookie) on the same routes is not selected.
 */
export function delegationTokenRequestOn(prefix: string): (request: FastifyRequest) => boolean {
  return (request) => {
    const path = String(request.url ?? "").split("?")[0];
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
    const auth = headerValue(request.headers.authorization);
    const m = typeof auth === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(auth) : null;
    return !!m && looksLikeDelegationToken(m[1]);
  };
}

/** Mints a Google ID token for `audience` (the target service URL). */
export type IdTokenProvider = (audience: string) => Promise<string>;

/**
 * Default ID token provider: google-auth-library getIdTokenClient (metadata server on Cloud Run). One client per
 * audience; each client caches its token until shortly before expiry.
 */
export interface IdTokenClientSource {
  getIdTokenClient(targetAudience: string): Promise<{ getRequestHeaders(url?: string | URL): Promise<Headers> }>;
}

export function createGoogleIdTokenProvider(auth: IdTokenClientSource = new GoogleAuth()): IdTokenProvider {
  const clients = new Map<string, ReturnType<IdTokenClientSource["getIdTokenClient"]>>();
  return async (audience) => {
    let c = clients.get(audience);
    if (!c) {
      c = auth.getIdTokenClient(audience);
      clients.set(audience, c);
      c.catch(() => clients.delete(audience));
    }
    const client = await c;
    const value = (await client.getRequestHeaders()).get("authorization");
    const m = typeof value === "string" ? /^Bearer\s+(\S+)$/i.exec(value) : null;
    if (!m) throw new Error("ID token client returned no bearer token");
    return m[1];
  };
}

/** The ID token audience for a request URL: its origin (a Cloud Run service URL). */
export function idTokenAudienceOf(url: string | URL): string {
  return new URL(String(url)).origin;
}

/**
 * Headers to add to an outbound service-to-service call: { "X-Serverless-Authorization": "Bearer <ID token>" } when
 * INTERNAL_CALLER_AUTH=required, else {}. Rejects when the token cannot be minted.
 */
export async function internalCallerHeaders(
  url: string | URL,
  provider: IdTokenProvider,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  if (!internalCallerAuthRequired(env)) return {};
  const token = await provider(idTokenAudienceOf(url));
  return { "X-Serverless-Authorization": `Bearer ${token}` };
}
