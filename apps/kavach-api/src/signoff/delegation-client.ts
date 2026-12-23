// Platform delegation client (LLD FR-012 §5.1, D-11; INT-PLATFORM-DELEGATION; API-PLAT-009 exchange mode).
// Exchanges the officer's launch-minted aud=kavach delegation token (kept server-side in the delegation store, never in
// the browser) for a per-app token: POST ${PLATFORM_API_URL}/api/v1/platform/delegation-tokens with HTTP Basic
// KAVACH_SERVICE_CLIENT_ID:KAVACH_SERVICE_CLIENT_SECRET and { audience, subjectToken }. Tokens are cached per
// officer × audience × subject jti until 30 s before exp. Any failure → DelegationUnavailable (logged with the platform
// error code; never a token or the secret). Tokens leave this process only as `Authorization: Bearer` to the owning app.
import { decodeJwt } from "jose";
import type { IdTokenProvider } from "@puda/api-core";
import { correlatedTracedFetch, createInternalFetch } from "../auth/internal-fetch";

export type TargetApp = "dopams" | "forensic" | "social-media";

export class DelegationUnavailable extends Error {
  readonly code = "DELEGATION_UNAVAILABLE" as const;
  constructor(reason: string) {
    super(`delegation unavailable: ${reason}`);
    this.name = "DelegationUnavailable";
  }
}

export interface DelegationLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
  info(obj: Record<string, unknown>, msg?: string): void;
}

export interface DelegationClientEnv {
  platformApiUrl?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface DelegationSession {
  username: string;
  kavachDelegationToken: string | null;
}

export interface DelegationClient {
  getAppToken(session: DelegationSession, aud: TargetApp, forceRefresh?: boolean): Promise<string>;
  forget(username: string): void;
  /** test/metrics: number of exchange POSTs sent */
  mintCount(): number;
}

export const DELEGATION_CACHE_MAX = 5000;
export const DELEGATION_REFRESH_MARGIN_MS = 30_000;
export const DELEGATION_MINT_TIMEOUT_MS = 3000;
const SUBJECT_MIN_REMAINING_MS = 5000;

export function createDelegationClient(
  env: DelegationClientEnv,
  log: DelegationLogger,
  opts: { now?: () => number; fetch?: typeof fetch; timeoutMs?: number; idTokenProvider?: IdTokenProvider; env?: NodeJS.ProcessEnv } = {},
): DelegationClient {
  const now = opts.now ?? (() => Date.now());
  // ADR-006 D-P7-1: tracedFetch (traceparent + X-Correlation-Id = the kavach request id); D-P7-5: plus kavach-api's
  // Google ID token in X-Serverless-Authorization when INTERNAL_CALLER_AUTH=required (Basic credential unchanged).
  const doFetch = createInternalFetch({ fetchImpl: opts.fetch ?? correlatedTracedFetch, idTokenProvider: opts.idTokenProvider, env: opts.env });
  const cache = new Map<string, { token: string; expMs: number }>();
  let mints = 0;

  const subjectInfo = (token: string | null): { jti: string; expMs: number } | null => {
    if (!token) return null;
    try {
      // verified at the kavach SSO exchange; decoded here only for its lifetime and cache key
      const p = decodeJwt(token);
      if (typeof p.exp !== "number" || typeof p.jti !== "string") return null;
      return { jti: p.jti, expMs: p.exp * 1000 };
    } catch {
      return null;
    }
  };

  return {
    mintCount: () => mints,
    forget(username) {
      const prefix = `${username}|`;
      for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
    },
    async getAppToken(session, aud, forceRefresh = false) {
      const subject = subjectInfo(session.kavachDelegationToken);
      if (!subject || subject.expMs <= now() + SUBJECT_MIN_REMAINING_MS) {
        log.warn({ aud, reason: "NO_SUBJECT_TOKEN", metric: "delegation_mint_total", outcome: "unavailable" }, "delegation unavailable");
        throw new DelegationUnavailable("no valid aud=kavach token for this session");
      }
      const key = `${session.username}|${aud}|${subject.jti}`;
      const hit = cache.get(key);
      if (hit && !forceRefresh && hit.expMs - DELEGATION_REFRESH_MARGIN_MS > now()) return hit.token;
      if (!env.platformApiUrl || !env.clientId || !env.clientSecret) {
        log.warn({ aud, reason: "NOT_CONFIGURED", metric: "delegation_mint_total", outcome: "unavailable" }, "delegation unavailable");
        throw new DelegationUnavailable("exchange not configured");
      }
      mints++;
      let res: Response;
      try {
        res = await doFetch(`${env.platformApiUrl}/api/v1/platform/delegation-tokens`, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${env.clientId}:${env.clientSecret}`, "utf8").toString("base64")}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ audience: aud, subjectToken: session.kavachDelegationToken, subjectTokenType: "urn:kavach:token-type:delegation" }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? DELEGATION_MINT_TIMEOUT_MS),
          redirect: "error",
        });
      } catch (e) {
        log.warn({ aud, reason: (e as Error).name, metric: "delegation_mint_total", outcome: "unavailable" }, "delegation exchange failed");
        throw new DelegationUnavailable("platform unreachable");
      }
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const b = body as { token?: unknown; expiresIn?: unknown; error?: { code?: unknown } } | null;
      if (!res.ok || !b || typeof b.token !== "string" || typeof b.expiresIn !== "number" || b.expiresIn <= 0) {
        const code = typeof b?.error?.code === "string" ? b.error.code : `HTTP_${res.status}`;
        log.warn({ aud, platformCode: code, metric: "delegation_mint_total", outcome: "refused" }, "delegation exchange refused");
        throw new DelegationUnavailable(code);
      }
      const expMs = now() + Math.min(b.expiresIn, 300) * 1000;
      if (cache.size >= DELEGATION_CACHE_MAX && !cache.has(key)) {
        const oldest = cache.keys().next().value as string | undefined;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.delete(key);
      cache.set(key, { token: b.token, expMs });
      let jti: string | null = null;
      try {
        jti = String(decodeJwt(b.token).jti ?? "");
      } catch {
        jti = null;
      }
      log.info({ aud, jti, metric: "delegation_mint_total", outcome: "minted" }, "delegation token minted");
      return b.token;
    },
  };
}
