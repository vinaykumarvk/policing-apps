// POST /api/v1/platform/delegation-tokens (API-PLAT-009 v4; AUTH-PLAT-009 v4; SR-DELEGATION-ISSUE; INT-PLATFORM-DELEGATION;
// SU-DELEGATION-TOKEN; Gate C F-005, F-010, att. 2 F-001; LLD FR-012 §5.1).
//
// Two callers:
//   (1) platform session → aud = kavach ONLY (the same token a kavach launch mints): claims from the session subject's
//       ACTIVE postings; an app audience in session mode → 403 DELEGATION_EXCHANGE_NOT_ALLOWED.
//   (2) token exchange (RFC 8693-style) → BOTH kavach-api's service credential (HTTP Basic KAVACH_SERVICE_CLIENT_ID /
//       secret, verified with argon2id against KAVACH_SERVICE_CLIENT_SECRET_HASH — checked FIRST, else
//       401 DELEGATION_EXCHANGE_UNAUTHENTICATED) AND body.subjectToken = a valid, unexpired aud = kavach delegation token.
//       Audience must be dopams | forensic | social-media. The minted token copies the subject's sub, jurisdiction,
//       postings and roles unchanged (never widened, postings not re-read); exp = min(iat + 300, subject exp).
// Every decision is audited as platform.delegation:issue (jti, audience, mode — never a token). Tokens are logged by jti
// only. Responses carry Cache-Control: no-store.
import { randomUUID, timingSafeEqual } from "node:crypto";
import argon2 from "argon2";
import { createLocalJWKSet, type JWK } from "jose";
import {
  ConfigError,
  DELEGATION_TOKEN_TTL_SECONDS,
  EXCHANGE_AUDIENCES,
  PlatformTokenError,
  mintDelegationToken,
  mintExchangedDelegationToken,
  verifyPlatformToken,
  type Audience,
  type PlatformSigningKey,
  type PostingClaim,
} from "../../../../packages/authz/src";
import { createAuthorizationDecisionEvidence, type AuthorizationDecisionEvidence } from "../../../../packages/audit-ledger/src";

export const DELEGATION_TOKENS_PATH = "/api/v1/platform/delegation-tokens";
export const DELEGATION_AUDIT_ACTION = "platform.delegation:issue";
export const SUBJECT_TOKEN_TYPE = "urn:kavach:token-type:delegation";
const AUDIENCES: readonly Audience[] = ["dopams", "forensic", "social-media", "kavach"];
const BODY_KEYS = new Set(["audience", "subjectToken", "subjectTokenType"]);

export interface KavachServiceClient {
  clientId: string;
  /** argon2id encoded hash of KAVACH_SERVICE_CLIENT_SECRET */
  secretHash: string;
}

/** KAVACH_SERVICE_CLIENT_ID + KAVACH_SERVICE_CLIENT_SECRET_HASH; both unset → null (exchange fails closed). */
export function kavachServiceClientFromEnv(env: NodeJS.ProcessEnv): KavachServiceClient | null {
  const clientId = env.KAVACH_SERVICE_CLIENT_ID?.trim() ?? "";
  const secretHash = env.KAVACH_SERVICE_CLIENT_SECRET_HASH?.trim() ?? "";
  if (!clientId && !secretHash) return null;
  if (!clientId || clientId.length > 200) throw new ConfigError("KAVACH_SERVICE_CLIENT_ID");
  if (!/^\$argon2id\$/.test(secretHash)) throw new ConfigError("KAVACH_SERVICE_CLIENT_SECRET_HASH");
  return { clientId, secretHash };
}

export interface SessionSubject {
  username: string;
  postings: PostingClaim[];
  roles: string[];
  /** for the audit evidence */
  userId: string;
}

export interface DelegationRouteOptions {
  signingKey?: PlatformSigningKey;
  /** public JWKS (current + previous key) used to verify subject tokens */
  jwks?: { keys: JWK[] };
  serviceClient?: KavachServiceClient | null;
  now: () => Date;
  /** session-mode subject (null without a valid platform session) */
  sessionSubject: (request: Request) => Promise<SessionSubject | null>;
  audit: (e: { outcome: "allow" | "deny"; reason: string; target: string; detail: Record<string, unknown> }) => Promise<void>;
}

type Reply = { status: number; body: Record<string, unknown> };

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function err(status: number, code: string): Reply {
  return { status, body: { error: { code } } };
}

function sameString(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab); // keep the comparison time independent of where the mismatch is
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** `Authorization: Basic base64(id:secret)` → {id, secret}; anything else → null. */
export function parseBasic(header: string | null): { id: string; secret: string } | null {
  if (!header) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]{4,2048})$/.exec(header.trim());
  if (!m) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(m[1], "base64").toString("utf8");
  } catch {
    return null;
  }
  const i = decoded.indexOf(":");
  if (i <= 0) return null;
  return { id: decoded.slice(0, i), secret: decoded.slice(i + 1) };
}

/**
 * security review S2: argon2id is memory-hard, so unauthenticated callers must not be able to trigger it at will. The
 * client id is not secret — a wrong id is refused without hashing; at most ARGON2_BUDGET_PER_MINUTE verifications run
 * per minute and at most ARGON2_MAX_CONCURRENT at once (beyond that → 429 RATE_LIMITED, nothing verified).
 */
export const ARGON2_BUDGET_PER_MINUTE = 600;
export const ARGON2_MAX_CONCURRENT = 8;
let windowStart = 0;
let windowCount = 0;
let inFlight = 0;

class Throttled extends Error {}

async function credentialOk(client: KavachServiceClient | null | undefined, basic: { id: string; secret: string } | null): Promise<boolean> {
  if (!client || !basic || !basic.secret || basic.secret.length > 512) return false;
  const idOk = sameString(basic.id, client.clientId);
  if (!idOk) return false;
  const t = Date.now();
  if (t - windowStart >= 60_000) {
    windowStart = t;
    windowCount = 0;
  }
  if (windowCount >= ARGON2_BUDGET_PER_MINUTE || inFlight >= ARGON2_MAX_CONCURRENT) throw new Throttled();
  windowCount++;
  inFlight++;
  let secretOk = false;
  try {
    secretOk = await argon2.verify(client.secretHash, basic.secret);
  } catch {
    secretOk = false;
  } finally {
    inFlight--;
  }
  return idOk && secretOk;
}

const TOKEN_STATUS: Record<string, number> = {
  DELEGATION_TOKEN_INVALID: 401,
  DELEGATION_TOKEN_EXPIRED: 401,
  DELEGATION_TOKEN_AUDIENCE: 403,
  PLATFORM_SSO_NOT_CONFIGURED: 503,
};

export const DELEGATION_POLICY_VERSION = "platform.delegation.v1";

/**
 * platform.delegation:issue evidence (API-PLAT-009 x-audit-action). The evidence row has no free-form detail column, so
 * subject, mode, audience and jti travel in resource_id; never a token or the service secret. allow = a token was minted
 * after the claims were verified (session or subject token), so claim_valid is true only then.
 */
export function delegationDecisionEvidence(e: {
  outcome: "allow" | "deny";
  reason: string;
  target: string;
  detail: Record<string, unknown>;
  now: Date;
}): Readonly<AuthorizationDecisionEvidence> {
  const resourceId = `sub=${e.target};mode=${String(e.detail.mode)};aud=${String(e.detail.audience)};jti=${String(e.detail.jti)}`;
  return createAuthorizationDecisionEvidence({
    occurred_at: e.now.toISOString(),
    correlation_id: `delegation-${randomUUID()}`,
    outcome: e.outcome,
    reason: e.reason,
    policy_version: DELEGATION_POLICY_VERSION,
    entitlement_policy_version: "platform.entitlements.v1",
    path: DELEGATION_TOKENS_PATH,
    action: DELEGATION_AUDIT_ACTION,
    claims_snapshot: { subject: e.outcome === "allow" ? e.target : null, session_id: null, source_version: null },
    resource: {
      kind: "platform_user",
      resource_id: resourceId,
      source_system: "platform-idp",
      source_record_id: resourceId,
      source_version: "platform.identity.v1",
      projection_version: "platform.identity.v1",
      source_status: "active",
      classification: "restricted",
      legal_hold_status: "none",
    },
    redaction_decision: {
      profile: "delegation-v1",
      fields_redacted: ["token", "subjectToken", "client_secret"],
      storage_uri_exposed: false,
      reason: "credential_material_never_logged",
    },
    decision_inputs: {
      server_verified: true,
      claim_valid: e.outcome === "allow",
      policy_present: true,
      resource_complete: true,
      projection_fresh: true,
      source_active: true,
      redaction_complete: true,
      storage_uri_exposed: false,
      legal_hold_checked: true,
      jurisdiction_checked: false,
      assignment_checked: false,
      clearance_checked: false,
      purpose_checked: false,
      mfa_checked: false,
    },
  });
}

export function createDelegationTokenRoute(options: DelegationRouteOptions) {
  const verifyKeys = options.jwks ?? (options.signingKey ? { keys: [options.signingKey.publicJwk] } : undefined);
  const resolver = verifyKeys ? createLocalJWKSet(verifyKeys) : null;

  const decide = async (request: Request): Promise<Reply & { mode: "session" | "exchange" | "unknown"; audience?: string; jti?: string; target: string }> => {
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => !BODY_KEYS.has(k))) {
      return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    }
    const b = body as { audience?: unknown; subjectToken?: unknown; subjectTokenType?: unknown };
    if (typeof b.audience !== "string") return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    if (b.subjectTokenType !== undefined && b.subjectTokenType !== SUBJECT_TOKEN_TYPE) {
      return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    }
    if (b.subjectToken !== undefined && (typeof b.subjectToken !== "string" || b.subjectToken.length < 16 || b.subjectToken.length > 8192)) {
      return { ...err(400, "ADMIN_BODY_INVALID"), mode: "unknown", target: "unknown" };
    }
    if (!AUDIENCES.includes(b.audience as Audience)) return { ...err(400, "DELEGATION_AUDIENCE_UNKNOWN"), mode: "unknown", target: "unknown" };
    const audience = b.audience as Audience;
    const basic = parseBasic(request.headers.get("authorization"));
    const hasBasicHeader = /^\s*Basic\s/i.test(request.headers.get("authorization") ?? "");
    if (!options.signingKey) return { ...err(503, "PLATFORM_SSO_NOT_CONFIGURED"), mode: "unknown", audience, target: "unknown" };

    if (typeof b.subjectToken === "string" || hasBasicHeader) {
      // ── (2) exchange: service credential FIRST (a leaked dlg token alone is useless — Gate C F-005) ──
      let credOk = false;
      try {
        credOk = await credentialOk(options.serviceClient, basic);
      } catch (e) {
        if (e instanceof Throttled) return { ...err(429, "RATE_LIMITED"), mode: "exchange", audience, target: "unknown" };
        throw e;
      }
      if (!credOk) {
        return { ...err(401, "DELEGATION_EXCHANGE_UNAUTHENTICATED"), mode: "exchange", audience, target: "unknown" };
      }
      if (typeof b.subjectToken !== "string") return { ...err(400, "ADMIN_BODY_INVALID"), mode: "exchange", audience, target: "unknown" };
      if (!EXCHANGE_AUDIENCES.includes(audience)) return { ...err(403, "DELEGATION_EXCHANGE_NOT_ALLOWED"), mode: "exchange", audience, target: "unknown" };
      if (!resolver) return { ...err(503, "PLATFORM_SSO_NOT_CONFIGURED"), mode: "exchange", audience, target: "unknown" };
      const now = options.now();
      try {
        const subject = await verifyPlatformToken(b.subjectToken, { kind: "delegation", expectedAud: "kavach", jwks: resolver, now });
        const minted = await mintExchangedDelegationToken(subject, audience, options.signingKey.key, options.signingKey.kid, now);
        return {
          status: 201,
          body: { token: minted.token, tokenType: "Bearer", expiresIn: minted.expiresIn, audience },
          mode: "exchange",
          audience,
          jti: minted.jti,
          target: subject.sub,
        };
      } catch (e) {
        const code = e instanceof PlatformTokenError ? e.code : "DELEGATION_TOKEN_INVALID";
        return { ...err(TOKEN_STATUS[code] ?? 401, code), mode: "exchange", audience, target: "unknown" };
      }
    }

    // ── (1) session mode: aud = kavach only ──
    const subject = await options.sessionSubject(request).catch(() => null);
    if (!subject) return { ...err(401, "AUTH_REQUIRED"), mode: "session", audience, target: "unknown" };
    if (audience !== "kavach") return { ...err(403, "DELEGATION_EXCHANGE_NOT_ALLOWED"), mode: "session", audience, target: subject.userId };
    const minted = await mintDelegationToken(
      { username: subject.username, postings: subject.postings, roles: subject.roles },
      "kavach",
      options.signingKey.key,
      options.signingKey.kid,
      options.now(),
      DELEGATION_TOKEN_TTL_SECONDS,
    );
    return {
      status: 201,
      body: { token: minted.token, tokenType: "Bearer", expiresIn: minted.expiresIn, audience: "kavach" },
      mode: "session",
      audience: "kavach",
      jti: minted.jti,
      target: subject.userId,
    };
  };

  return {
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname !== DELEGATION_TOKENS_PATH) return null;
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ error: { code: "METHOD_NOT_ALLOWED" } }), {
          status: 405,
          headers: { "content-type": "application/json; charset=utf-8", allow: "POST", "cache-control": "no-store" },
        });
      }
      const r = await decide(request);
      const code = (r.body.error as { code?: string } | undefined)?.code;
      await options
        .audit({
          outcome: r.status === 201 ? "allow" : "deny",
          reason: r.status === 201 ? "ISSUED" : code ?? "DENIED",
          target: r.target,
          detail: { mode: r.mode, audience: r.audience ?? null, jti: r.jti ?? null },
        })
        .catch(() => undefined);
      // log the jti only — never a token (INT-PLATFORM-DELEGATION)
      console.log(JSON.stringify({ event: "platform_delegation_issue", mode: r.mode, audience: r.audience ?? null, status: r.status, jti: r.jti ?? null, code: code ?? null }));
      return reply(r.status, r.body);
    },
  };
}
