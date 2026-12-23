// ADR-006 D-P7-5 (p7-contract.md section 5): POST /api/v1/platform/delegation-tokens in exchange mode is called by
// kavach-api only (HTTP Basic KAVACH_SERVICE_CLIENT_ID:… in Authorization). On Cloud Run (INTERNAL_CALLER_AUTH=required)
// the call must also carry kavach-api's Google ID token in X-Serverless-Authorization: api-core
// createInternalCallerGuard with callers ["kavach-api"]. Session-mode requests (a platform session cookie, no Basic
// credential) are an officer's own and are not guarded. platform-api is a plain node:http server, so the Fastify hook
// runs against a minimal request / reply adapter here.
import type { FastifyReply, FastifyRequest } from "fastify";
import { createInternalCallerGuard, type InternalCallerGuardOptions } from "@puda/api-core";
import { DELEGATION_TOKENS_PATH } from "./delegation-routes";

export const DELEGATION_TOKENS_CALLERS = ["kavach-api"] as const;

type GuardOpts = Omit<InternalCallerGuardOptions, "callers" | "when">;

/** True for the exchange-mode call (POST delegation-tokens with an HTTP Basic service credential). */
export function isDelegationExchangeRequest(request: Request): boolean {
  if (request.method !== "POST" || new URL(request.url).pathname !== DELEGATION_TOKENS_PATH) return false;
  return /^Basic\s/i.test(request.headers.get("authorization") ?? "");
}

/**
 * The guard for POST /api/v1/platform/delegation-tokens as a Request → Response | null step: a 401 / 403 Response when
 * the internal caller check refuses, null when the request may continue (not this route, not exchange mode, not
 * enforced, or an allowed caller).
 */
export function createDelegationTokensCallerGuard(opts: GuardOpts = {}) {
  const guard = createInternalCallerGuard({ ...opts, callers: [...DELEGATION_TOKENS_CALLERS] });
  return async function delegationTokensCallerGuard(request: Request): Promise<Response | null> {
    if (!isDelegationExchangeRequest(request)) return null;
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    let status = 200;
    let body: unknown;
    let sent = false;
    const replyHeaders: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
    const reply = {
      code(s: number) { status = s; return reply; },
      header(k: string, v: string) { replyHeaders[k.toLowerCase()] = v; return reply; },
      send(payload: unknown) { body = payload; sent = true; return reply; },
    };
    await guard({ headers, method: request.method, url: new URL(request.url).pathname } as unknown as FastifyRequest, reply as unknown as FastifyReply);
    if (!sent) return null;
    return new Response(JSON.stringify(body), { status, headers: replyHeaders });
  };
}
