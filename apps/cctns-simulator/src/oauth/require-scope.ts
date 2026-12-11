/**
 * Bearer guard (LLD FR-003 §4.2) and the per-client rate limit (600/min, INT-CCTNS-SIM-API).
 * 401 CCTNS_AUTH_REQUIRED (no bearer) · 401 CCTNS_TOKEN_INVALID (bad/expired token, inactive client) ·
 * 403 CCTNS_SCOPE_INSUFFICIENT · 429 RATE_LIMITED with Retry-After.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { cctnsError } from "../errors";
import { verifyToken } from "./token";

declare module "fastify" {
  interface FastifyRequest {
    clientId?: string;
    /** Scopes of the verified bearer token (set by the guard). */
    tokenScopes?: string[];
  }
}

/** Fixed one-minute window per key. */
export class RateLimiter {
  private readonly hits = new Map<string, { start: number; n: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs = 60000,
    private readonly now: () => number = Date.now,
  ) {}
  /** Returns 0 when allowed, else the seconds until the window resets. */
  take(key: string): number {
    const t = this.now();
    let h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) {
      h = { start: t, n: 0 };
      this.hits.set(key, h);
      if (this.hits.size > 10000) for (const [k, v] of this.hits) if (t - v.start >= this.windowMs) this.hits.delete(k);
    }
    h.n++;
    return h.n > this.max ? Math.max(1, Math.ceil((h.start + this.windowMs - t) / 1000)) : 0;
  }
}

export function rateLimited(reply: FastifyReply, retryAfterS: number): FastifyReply {
  return cctnsError(reply, 429, "RATE_LIMITED", "Too many requests", { headers: { "Retry-After": String(retryAfterS) } });
}

export interface GuardDeps {
  secret: string;
  isActive: (clientId: string) => Promise<boolean>;
  limiter: RateLimiter;
}

export function requireScope(deps: GuardDeps, scope: string) {
  return async function guard(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    const h = req.headers.authorization;
    const m = typeof h === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
    if (!m) {
      reply.header("WWW-Authenticate", 'Bearer realm="cctns"');
      return cctnsError(reply, 401, "CCTNS_AUTH_REQUIRED", "Bearer access token required");
    }
    let claims;
    try {
      claims = verifyToken(deps.secret, m[1]);
    } catch {
      reply.header("WWW-Authenticate", 'Bearer error="invalid_token"');
      return cctnsError(reply, 401, "CCTNS_TOKEN_INVALID", "Access token is invalid or expired");
    }
    if (!(await deps.isActive(claims.sub))) {
      reply.header("WWW-Authenticate", 'Bearer error="invalid_token"');
      return cctnsError(reply, 401, "CCTNS_TOKEN_INVALID", "Access token is invalid or expired");
    }
    req.clientId = claims.sub;
    req.tokenScopes = claims.scope.split(" ");
    if (!req.tokenScopes.includes(scope)) {
      reply.header("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${scope}"`);
      return cctnsError(reply, 403, "CCTNS_SCOPE_INSUFFICIENT", `Scope ${scope} required`);
    }
    const wait = deps.limiter.take(`sub:${claims.sub}`);
    if (wait) return rateLimited(reply, wait);
  };
}
