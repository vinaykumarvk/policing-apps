// Shared domain verifier (ADR-006 Phase 1, P1-04; decisions D-P1-1, D-P1-2, D-P1-4 in docs/spec/adr006-p1/decisions.md).
//
// Every domain API registers createPlatformTokenAuth: it accepts ONLY a platform access token (at+jwt, EdDSA, issued
// by platform-api for this domain's audience) and fills request.authUser from its claims. It never mints a token and
// never writes a cookie; sessions, refresh and logout live in platform-api.
//
//   token source  Authorization: Bearer <at+jwt> first, else the cookie pp_at_<audience>. Cookies of other
//                 audiences are never read.
//   refusal       401 {error:{code, message}} with TOKEN_MISSING | TOKEN_EXPIRED | TOKEN_INVALID | TOKEN_AUDIENCE |
//                 TOKEN_TYPE (codes from authz verifyAccessToken plus TOKEN_MISSING).
//   actor         D-P1-4: the domain's user_account stays as an actor directory for foreign keys. The first request
//                 of a user upserts (user_id, username, full_name) - never a password or credential column - and the
//                 result is cached per process for 5 minutes. Upsert failure -> 503 AUTH_STATE_UNAVAILABLE.
//   JWKS          createJwksResolver (PLATFORM_TOKEN_PUBLIC_KEYS or PLATFORM_TOKEN_JWKS_URL); with NODE_ENV=production
//                 a missing JWKS throws at creation (the service refuses to start).
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  accessTokenCookieName,
  createJwksResolver,
  isAccessTokenAudience,
  verifyAccessToken,
  type AccessTokenClaims,
  type JwksResolver,
} from "@policing-platform/authz";
import type { AuthPayload, QueryFn } from "../types";
import { AUTH_STATE_RETRY_AFTER_S, AUTH_STATE_UNAVAILABLE } from "../security/pg-rate-limit-store";

export type PlatformTokenErrorCode = "TOKEN_MISSING" | "TOKEN_EXPIRED" | "TOKEN_INVALID" | "TOKEN_AUDIENCE" | "TOKEN_TYPE";

/** Actor identity taken from a verified token, handed to the upsert. */
export interface PlatformActor {
  userId: string;
  username: string;
}

/** What the actor directory reports back (all optional; defaults apply when absent). */
export interface PlatformActorRecord {
  /** Local actor id when it differs from the token sub (D-P1-8 username mapping); default sub. */
  userId?: string | null;
  userType?: string | null;
  unitId?: string | null;
}

export type UpsertActorFn = (actor: PlatformActor, queryFn: QueryFn) => Promise<PlatformActorRecord | void>;

export interface PlatformTokenAuthConfig {
  /** This domain's service id (D-P1-1): dopams | forensic | social-media | kavach | iqw | knowledge. */
  audience: string;
  /** Platform JWKS (createJwksResolver / platformJwksFromEnv). Null is allowed outside production: every token is refused. */
  jwks: JwksResolver | null | undefined;
  queryFn: QueryFn;
  /** Exact request paths (query string ignored) that bypass authentication. */
  publicRoutes: string[];
  /** Replaces the default user_account upsert (e.g. a schema-qualified actor table). */
  upsertActor?: UpsertActorFn;
  /** Actor cache lifetime; default 5 minutes. */
  actorCacheTtlMs?: number;
  /** Defaults to process.env.NODE_ENV. */
  nodeEnv?: string;
  /** Clock for token time checks and the actor cache (tests). */
  now?: () => Date;
}

export const PLATFORM_ACTOR_CACHE_TTL_MS = 5 * 60 * 1000;
/** Bound on the per-process actor cache; the oldest entry is evicted first. */
export const PLATFORM_ACTOR_CACHE_MAX = 10_000;
/** userType when the actor directory returns no row (route code keeps reading AuthPayload.userType). */
export const DEFAULT_PLATFORM_USER_TYPE = "OFFICER";

const TOKEN_MESSAGES: Record<PlatformTokenErrorCode, string> = {
  TOKEN_MISSING: "A platform access token is required",
  TOKEN_EXPIRED: "The platform access token has expired",
  TOKEN_INVALID: "The platform access token is invalid",
  TOKEN_AUDIENCE: "The platform access token is not issued for this service",
  TOKEN_TYPE: "The credential is not a platform access token",
};

/**
 * Default actor upsert (D-P1-4): INSERT ... ON CONFLICT (user_id) DO UPDATE on user_account. Writes identity columns
 * only (user_id, username, full_name); full_name is seeded from the username on first sight and never overwritten.
 */
export const DEFAULT_ACTOR_UPSERT_SQL =
  "INSERT INTO user_account (user_id, username, full_name) VALUES ($1, $2, $2) " +
  "ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username, updated_at = NOW() " +
  "RETURNING user_type, unit_id";

export const defaultUpsertActor: UpsertActorFn = async (actor, queryFn) => {
  const res = await queryFn(DEFAULT_ACTOR_UPSERT_SQL, [actor.userId, actor.username]);
  const row = res.rows?.[0];
  return row ? { userType: row.user_type ?? null, unitId: row.unit_id ?? null } : {};
};

/** D-P1-8: the local actor that owns a username. */
export const ACTOR_BY_USERNAME_SQL = "SELECT user_id, user_type, unit_id FROM user_account WHERE username = $1";
/** D-P1-8: first sight of a username. DO NOTHING on any unique key (user_id or username), never an error. */
export const ACTOR_INSERT_SQL =
  "INSERT INTO user_account (user_id, username, full_name) VALUES ($1, $2, $2) " +
  "ON CONFLICT DO NOTHING RETURNING user_id, user_type, unit_id";
/** D-P1-8: the sub already owns a row under another username (renamed on the platform) and the new name is free. */
export const ACTOR_RENAME_SQL =
  "UPDATE user_account SET username = $2, updated_at = NOW() WHERE user_id = $1 " +
  "AND NOT EXISTS (SELECT 1 FROM user_account WHERE username = $2) RETURNING user_id, user_type, unit_id";

const UNIQUE_VIOLATION = "23505";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** RFC 4122 namespace for platform subs that carry no UUID (fixed; changing it would re-map every such actor). */
const PLATFORM_SUB_NAMESPACE = "6f1c2a7e-0d4b-5c3e-9a61-2b8f4d7e9c10";

/**
 * Local user_account.user_id (a UUID column) for a platform sub. The platform issues subs as `user-<uuid>`, which
 * Postgres refuses as a UUID (22P02 → 503 AUTH_STATE_UNAVAILABLE on first sight). A bare UUID is kept, `user-<uuid>`
 * becomes its UUID, and any other sub maps to a stable name-based UUID v5, so the same sub always yields the same id.
 */
export function platformSubToActorId(sub: string): string {
  if (UUID_RE.test(sub)) return sub.toLowerCase();
  const m = /^user-(.+)$/i.exec(sub);
  if (m && UUID_RE.test(m[1])) return m[1].toLowerCase();
  const ns = Buffer.from(PLATFORM_SUB_NAMESPACE.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(ns).update(sub, "utf8").digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

function actorRecord(row: { user_id: string; user_type?: string | null; unit_id?: string | null }): PlatformActorRecord {
  return { userId: row.user_id, userType: row.user_type ?? null, unitId: row.unit_id ?? null };
}

/**
 * Domain actor resolution (D-P1-8). The token's preferred_username is matched to user_account by exact username;
 * when a row exists, its user_id becomes request.authUser.userId, so existing foreign keys and history stay with
 * the same actor. Otherwise a new actor is inserted with user_id = sub (identity columns only, no credential
 * column). A concurrent insert or a sub that already owns a row under an older username is resolved without ever
 * surfacing the username unique-key violation.
 */
export const usernameMappedUpsertActor: UpsertActorFn = async (actor, queryFn) => {
  const byName = async () => (await queryFn(ACTOR_BY_USERNAME_SQL, [actor.username])).rows?.[0];
  const existing = await byName();
  if (existing) return actorRecord(existing);

  const localId = platformSubToActorId(actor.userId);
  const inserted = (await queryFn(ACTOR_INSERT_SQL, [localId, actor.username])).rows?.[0];
  if (inserted) return actorRecord(inserted);

  // Nothing inserted: either another request inserted the username first, or the sub's row has another username.
  const raced = await byName();
  if (raced) return actorRecord(raced);
  try {
    const renamed = (await queryFn(ACTOR_RENAME_SQL, [localId, actor.username])).rows?.[0];
    if (renamed) return actorRecord(renamed);
  } catch (err) {
    if ((err as { code?: string })?.code !== UNIQUE_VIOLATION) throw err;
  }
  const late = await byName();
  if (late) return actorRecord(late);
  throw new Error("usernameMappedUpsertActor: actor could not be resolved");
};

/** JWKS from PLATFORM_TOKEN_PUBLIC_KEYS (inline JSON) or PLATFORM_TOKEN_JWKS_URL; null when neither is set. */
export function platformJwksFromEnv(env: NodeJS.ProcessEnv = process.env): JwksResolver | null {
  return createJwksResolver({
    publicKeysJson: env.PLATFORM_TOKEN_PUBLIC_KEYS,
    jwksUrl: env.PLATFORM_TOKEN_JWKS_URL,
    nodeEnv: env.NODE_ENV,
  });
}

/** Bearer value when the Authorization header carries a non-empty Bearer credential. */
function bearerToken(header: unknown): string | null {
  if (typeof header !== "string") return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1] : null;
}

interface CachedActor {
  username: string;
  record: PlatformActorRecord;
  expiresAt: number;
}

export function createPlatformTokenAuth(config: PlatformTokenAuthConfig) {
  const { audience, jwks, queryFn, publicRoutes, upsertActor = defaultUpsertActor } = config;
  if (!isAccessTokenAudience(audience)) throw new Error(`createPlatformTokenAuth: unknown audience ${String(audience)}`);
  if (typeof queryFn !== "function") throw new Error("createPlatformTokenAuth: queryFn is required");
  const nodeEnv = "nodeEnv" in config ? config.nodeEnv : process.env.NODE_ENV;
  if (!jwks && nodeEnv === "production") {
    throw new Error("createPlatformTokenAuth: platform JWKS missing (set PLATFORM_TOKEN_PUBLIC_KEYS or PLATFORM_TOKEN_JWKS_URL)");
  }
  const cookieName = accessTokenCookieName(audience);
  const publicSet = new Set(publicRoutes ?? []);
  const ttlMs = config.actorCacheTtlMs ?? PLATFORM_ACTOR_CACHE_TTL_MS;
  const clock = config.now ?? (() => new Date());

  const actorCache = new Map<string, CachedActor>();
  const inflight = new Map<string, Promise<PlatformActorRecord>>();

  /** Upserts the actor at most once per user per cache window; concurrent first requests share one upsert. */
  async function ensureActor(actor: PlatformActor): Promise<PlatformActorRecord> {
    const nowMs = clock().getTime();
    const hit = actorCache.get(actor.userId);
    if (hit && hit.expiresAt > nowMs && hit.username === actor.username) return hit.record;
    const key = `${actor.userId}\u0000${actor.username}`;
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const record = (await upsertActor(actor, queryFn)) || {};
      actorCache.delete(actor.userId);
      if (actorCache.size >= PLATFORM_ACTOR_CACHE_MAX) {
        const oldest = actorCache.keys().next().value;
        if (oldest !== undefined) actorCache.delete(oldest);
      }
      actorCache.set(actor.userId, { username: actor.username, record, expiresAt: clock().getTime() + ttlMs });
      return record;
    })();
    inflight.set(key, p);
    try {
      return await p;
    } finally {
      inflight.delete(key);
    }
  }

  function refuse(reply: FastifyReply, code: PlatformTokenErrorCode): FastifyReply {
    return reply
      .code(401)
      .header("WWW-Authenticate", code === "TOKEN_MISSING" ? "Bearer" : 'Bearer error="invalid_token"')
      .send({ error: { code, message: TOKEN_MESSAGES[code] } });
  }

  function unavailable(reply: FastifyReply): FastifyReply {
    return reply
      .code(503)
      .header("Retry-After", String(AUTH_STATE_RETRY_AFTER_S))
      .send({ error: { code: AUTH_STATE_UNAVAILABLE, message: "Authentication state is unavailable; try again shortly" } });
  }

  /** Maps verified claims onto the AuthPayload route code already reads. */
  function toAuthPayload(claims: AccessTokenClaims, record: PlatformActorRecord): AuthPayload {
    const payload: AuthPayload = {
      userId: record.userId || claims.sub,
      username: claims.preferred_username,
      userType: record.userType || DEFAULT_PLATFORM_USER_TYPE,
      roles: [...claims.roles],
      jti: claims.jti,
      unitId: record.unitId ?? null,
      platformScope: { tenant: claims.scope.tenant, nodes: [...claims.scope.nodes] },
      postings: claims.postings.map((p) => ({ ...p })),
      sid: claims.sid,
      // Data-scope code reads the tenant/node paths under their existing names.
      tenant: claims.scope.tenant,
      scopePaths: [...claims.scope.nodes],
    };
    if (typeof claims.stepup_at === "number") payload.stepupAt = claims.stepup_at;
    return payload;
  }

  /** Reads and verifies the request's token. Never throws. */
  async function authenticate(
    request: FastifyRequest,
  ): Promise<{ ok: true; claims: AccessTokenClaims; token: string } | { ok: false; code: PlatformTokenErrorCode }> {
    const cookies = (request.cookies ?? {}) as Record<string, string | undefined>;
    const token = bearerToken(request.headers.authorization) ?? (cookies[cookieName] || null);
    if (!token) return { ok: false, code: "TOKEN_MISSING" };
    const result = await verifyAccessToken(token, { audience, jwks, now: clock() });
    return result.ok ? { ok: true, claims: result.claims, token } : { ok: false, code: result.code };
  }

  function register(app: FastifyInstance): void {
    app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      const path = request.url.split("?")[0];
      if (publicSet.has(path)) return;
      // Platform delegation tokens on /api/v1/ai-outputs* are verified by createDelegationAuth, which runs first;
      // that path is retired in P1-07. A dlg+jwt reaching this hook is refused like any other non-access token.
      if (request.authUser && request.signoffPrincipalSource === "delegation") return;

      const auth = await authenticate(request);
      if (!auth.ok) return refuse(reply, auth.code);
      const { claims, token } = auth;

      let record: PlatformActorRecord;
      try {
        record = await ensureActor({ userId: claims.sub, username: claims.preferred_username });
      } catch {
        return unavailable(reply);
      }
      request.authUser = toAuthPayload(claims, record);
      request.authToken = token;
    });
  }

  return {
    register,
    authenticate,
    cookieName,
    audience,
    /** Drops the actor cache (tests, or after an actor-directory migration). */
    clearActorCache: () => actorCache.clear(),
  };
}

export type PlatformTokenAuth = ReturnType<typeof createPlatformTokenAuth>;

/** Chassis health probe paths; public by default under registerPlatformAuth (ADR-006 D-P1-1, D-P3-2). */
export const PLATFORM_PUBLIC_ROUTES: readonly string[] = Object.freeze(["/health", "/ready"]);

export interface RegisterPlatformAuthOptions {
  /** This domain's service id (D-P1-1). */
  audience: string;
  queryFn: QueryFn;
  /** Exact request paths (query string ignored) that bypass authentication; default PLATFORM_PUBLIC_ROUTES. */
  publicRoutes?: string[];
  /** Actor directory upsert; default usernameMappedUpsertActor (D-P1-8). */
  upsertActor?: UpsertActorFn;
  /** Platform JWKS; default platformJwksFromEnv() read when the app is built. */
  jwks?: JwksResolver | null;
}

/**
 * ADR-006 D-P3-2: a domain API's platform-token auth in one call. Accepts only platform access tokens (at+jwt for this
 * audience) from the pp_at_<audience> cookie or Authorization: Bearer; the health probes stay public. Sessions,
 * refresh, logout and step-up verification live in platform-api.
 */
export function registerPlatformAuth(app: FastifyInstance, options: RegisterPlatformAuthOptions): PlatformTokenAuth {
  const auth = createPlatformTokenAuth({
    audience: options.audience,
    jwks: options.jwks !== undefined ? options.jwks : platformJwksFromEnv(),
    queryFn: options.queryFn,
    publicRoutes: options.publicRoutes ?? [...PLATFORM_PUBLIC_ROUTES],
    upsertActor: options.upsertActor ?? usernameMappedUpsertActor,
  });
  auth.register(app);
  return auth;
}

/**
 * GET /api/v1/auth/me for a domain behind createPlatformTokenAuth: returns the identity carried by the verified
 * token (request.authUser); no database or credential lookup.
 */
export function registerPlatformAuthMeRoute(app: FastifyInstance, path = "/api/v1/auth/me"): void {
  app.get(path, async (request, reply) => {
    const u = request.authUser;
    if (!u) return reply.code(401).send({ error: { code: "TOKEN_MISSING", message: TOKEN_MESSAGES.TOKEN_MISSING } });
    return {
      user: {
        userId: u.userId,
        username: u.username,
        userType: u.userType,
        roles: u.roles,
        unitId: u.unitId,
        platformScope: u.platformScope,
        postings: u.postings ?? [],
        sid: u.sid,
        stepupAt: u.stepupAt ?? null,
      },
    };
  });
}
