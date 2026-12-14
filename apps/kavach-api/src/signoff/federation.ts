// Source adapters of the federated sign-off queue (LLD FR-012 §5.2, §5.5; INT-SIGNOFF-FEDERATION; ADR-K8).
//   kavach      → no HTTP: list / get / sign on the kavach pool with the session principal
//   dopams | forensic | social-media → the owning app's API-SIGN-001/002/003 with a per-app delegation token
//     (Authorization: Bearer, X-Request-Id = kavach request id), 4000 ms per call, redirects refused. One forced re-mint
//     and one retry on 401 DELEGATION_TOKEN_EXPIRED; no other retry (a POST may have committed).
// Adapters never reject: list failures become { ok: false, error } so one app down never fails the queue (AT-FR012-32).
import type { Pool } from "pg";
import { decodeCursor, get, isSignableBy, list, type AiOutput, type VerifiedPrincipal } from "@puda/ai-signoff";
import { DelegationUnavailable, type DelegationClient, type DelegationSession, type TargetApp } from "./delegation-client";
import type { SourceApp } from "./queue-cursor";
import type { IdTokenProvider } from "@puda/api-core";
import { correlatedTracedFetch, createInternalFetch } from "../auth/internal-fetch";

export const FEDERATION_TIMEOUT_MS = 4000;
export const COUNT_BUDGET_MS = 1500;
export const COUNT_CACHE_TTL_MS = 60_000;
export const COUNT_CACHE_MAX = 5000;

export type SourceResult =
  | { app: SourceApp; ok: true; items: AiOutput[]; nextCursor: string | null }
  | { app: SourceApp; ok: false; error: "SIGNOFF_APP_UNAVAILABLE" | "DELEGATION_UNAVAILABLE" };

export interface FederationCtx {
  principal: VerifiedPrincipal;
  session: DelegationSession;
  requestId: string;
}

export interface FederationLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
  info(obj: Record<string, unknown>, msg?: string): void;
}

export interface FederationDeps {
  kavachPool: Pool;
  delegation: DelegationClient;
  appUrls: Partial<Record<TargetApp, string>>;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** D-P7-5: ID token source for X-Serverless-Authorization (default: metadata server); tests inject a double. */
  idTokenProvider?: IdTokenProvider;
  /** D-P7-5: INTERNAL_CALLER_AUTH source (default process.env). */
  env?: NodeJS.ProcessEnv;
  log: FederationLogger;
  now?: () => number;
}

export interface Relay {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/** security review S9: a source's cursor must be a D-9 cursor, else that source is treated as unavailable. */
function validSourceCursor(c: unknown): boolean {
  if (c === null || c === undefined) return true;
  if (typeof c !== "string") return false;
  try {
    decodeCursor(c);
    return true;
  } catch {
    return false;
  }
}

function isOutputLike(x: unknown): x is AiOutput {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return typeof o.outputId === "string" && UUID_RE.test(o.outputId) && typeof o.createdAt === "string" && ISO_RE.test(o.createdAt) && typeof o.outputType === "string" && typeof o.nodePath === "string";
}

export function createFederation(deps: FederationDeps) {
  // ADR-006 D-P7-1: tracedFetch (traceparent + X-Correlation-Id = the kavach request id); D-P7-5: plus kavach-api's
  // Google ID token in X-Serverless-Authorization when INTERNAL_CALLER_AUTH=required (the officer's token stays in
  // Authorization).
  const doFetch = createInternalFetch({ fetchImpl: deps.fetch ?? correlatedTracedFetch, idTokenProvider: deps.idTokenProvider, env: deps.env });
  const now = deps.now ?? (() => Date.now());
  const countCache = new Map<string, { at: number; value: CountResult }>();

  /** One HTTP call to an owning app with the officer's per-app token; one re-mint + retry on DELEGATION_TOKEN_EXPIRED. */
  async function call(
    app: TargetApp,
    ctx: FederationCtx,
    path: string,
    init: { method: "GET" | "POST"; body?: string },
    timeoutMs: number,
  ): Promise<{ kind: "delegation" } | { kind: "network"; reason: string } | { kind: "response"; status: number; json: unknown; retryAfter: string | null }> {
    const base = deps.appUrls[app];
    if (!base) return { kind: "network", reason: "NOT_CONFIGURED" };
    for (let attempt = 0; attempt < 2; attempt++) {
      let token: string;
      try {
        token = await deps.delegation.getAppToken(ctx.session, app, attempt > 0);
      } catch (e) {
        if (e instanceof DelegationUnavailable) return { kind: "delegation" };
        return { kind: "delegation" };
      }
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method: init.method,
          headers: {
            authorization: `Bearer ${token}`,
            "x-request-id": ctx.requestId.slice(0, 100),
            accept: "application/json",
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
      } catch (e) {
        return { kind: "network", reason: (e as Error).name };
      }
      let json: unknown = undefined;
      try {
        json = await res.json();
      } catch {
        json = undefined;
      }
      const code = (json as { error?: unknown } | undefined)?.error;
      if (res.status === 401 && code === "DELEGATION_TOKEN_EXPIRED" && attempt === 0) continue;
      return { kind: "response", status: res.status, json, retryAfter: res.headers.get("retry-after") };
    }
    return { kind: "network", reason: "RETRY_EXHAUSTED" };
  }

  async function listSource(
    app: SourceApp,
    ctx: FederationCtx,
    q: { limit: number; cursor: string | null; outputType?: string; nodePath?: string },
    timeoutMs = deps.timeoutMs ?? FEDERATION_TIMEOUT_MS,
  ): Promise<SourceResult> {
    if (app === "kavach") {
      try {
        const client = await deps.kavachPool.connect();
        try {
          const r = await list(client, {
            scopePaths: ctx.principal.scopePaths,
            status: "PENDING_REVIEW",
            limit: q.limit,
            ...(q.cursor ? { cursor: q.cursor } : {}),
            ...(q.outputType ? { outputType: q.outputType } : {}),
            ...(q.nodePath ? { nodePath: q.nodePath } : {}),
          });
          return { app, ok: true, items: r.items, nextCursor: r.nextCursor };
        } finally {
          client.release();
        }
      } catch (e) {
        deps.log.warn({ app, code: "SIGNOFF_APP_UNAVAILABLE", error: (e as Error).message, metric: "signoff_source_unavailable_total" }, "kavach source failed");
        return { app, ok: false, error: "SIGNOFF_APP_UNAVAILABLE" };
      }
    }
    const params = new URLSearchParams({ status: "PENDING_REVIEW", limit: String(q.limit) });
    if (q.cursor) params.set("cursor", q.cursor);
    if (q.outputType) params.set("outputType", q.outputType);
    if (q.nodePath) params.set("nodePath", q.nodePath);
    const r = await call(app, ctx, `/api/v1/ai-outputs?${params.toString()}`, { method: "GET" }, timeoutMs);
    if (r.kind === "delegation") {
      deps.log.warn({ app, code: "DELEGATION_UNAVAILABLE", metric: "signoff_source_unavailable_total" }, "source unavailable");
      return { app, ok: false, error: "DELEGATION_UNAVAILABLE" };
    }
    const body = r.kind === "response" ? (r.json as { app?: unknown; items?: unknown; nextCursor?: unknown } | undefined) : undefined;
    if (
      r.kind !== "response" ||
      r.status !== 200 ||
      !body ||
      !Array.isArray(body.items) ||
      !body.items.every(isOutputLike) ||
      !validSourceCursor(body.nextCursor)
    ) {
      deps.log.warn(
        { app, code: "SIGNOFF_APP_UNAVAILABLE", status: r.kind === "response" ? r.status : r.reason, metric: "signoff_source_unavailable_total" },
        "source unavailable",
      );
      return { app, ok: false, error: "SIGNOFF_APP_UNAVAILABLE" };
    }
    // the owning app is the source of truth for its items; the tag is ours (never trust a foreign app id)
    const items = (body.items as AiOutput[]).slice(0, q.limit).map((it) => ({ ...it, app }));
    return { app, ok: true, items, nextCursor: (body.nextCursor as string | null | undefined) ?? null };
  }

  async function getSourceItem(app: TargetApp, ctx: FederationCtx, outputId: string): Promise<Relay> {
    const r = await call(app, ctx, `/api/v1/ai-outputs/${encodeURIComponent(outputId)}`, { method: "GET" }, deps.timeoutMs ?? FEDERATION_TIMEOUT_MS);
    if (r.kind === "delegation") return unavailable("DELEGATION_UNAVAILABLE");
    if (r.kind === "response" && r.json !== undefined && (r.status === 200 || r.status === 404)) {
      if (r.status === 200 && isOutputLike(r.json)) return { status: 200, body: { ...(r.json as object), app } };
      if (r.status === 404 && typeof (r.json as { error?: unknown })?.error === "string") return { status: 404, body: r.json };
    }
    return unavailable("SIGNOFF_APP_UNAVAILABLE");
  }

  async function forwardSignoff(app: TargetApp, ctx: FederationCtx, outputId: string, body: object): Promise<Relay> {
    const r = await call(
      app,
      ctx,
      `/api/v1/ai-outputs/${encodeURIComponent(outputId)}/signoff`,
      { method: "POST", body: JSON.stringify(body) },
      deps.timeoutMs ?? FEDERATION_TIMEOUT_MS,
    );
    if (r.kind === "delegation") return unavailable("DELEGATION_UNAVAILABLE");
    if (r.kind === "response" && r.json && typeof r.json === "object") {
      const j = r.json as { error?: unknown; signoff?: unknown };
      if (typeof j.error === "string" || (j.signoff && typeof j.signoff === "object")) {
        return { status: r.status, body: r.json, ...(r.retryAfter ? { headers: { "Retry-After": r.retryAfter } } : {}) };
      }
    }
    return unavailable("SIGNOFF_APP_UNAVAILABLE");
  }

  async function getKavachItem(ctx: FederationCtx, outputId: string): Promise<AiOutput | null> {
    const client = await deps.kavachPool.connect();
    try {
      return await get(client, outputId, ctx.principal.scopePaths);
    } finally {
      client.release();
    }
  }

  /** §5.5 dashboard tile PENDING_SIGNOFFS: signable items over the first page of each source (1500 ms budget). */
  async function countSignable(ctx: FederationCtx): Promise<CountResult> {
    const key = ctx.principal.username;
    const hit = countCache.get(key);
    if (hit && now() - hit.at < COUNT_CACHE_TTL_MS) return hit.value;
    const apps: SourceApp[] = ["kavach", "dopams", "forensic", "social-media"];
    const results = await Promise.all(apps.map((a) => listSource(a, ctx, { limit: 200, cursor: null }, COUNT_BUDGET_MS)));
    const t = new Date(now());
    const p = { username: ctx.principal.username, postings: ctx.principal.postings };
    let count = 0;
    let expiringWithinHour = 0;
    for (const r of results) {
      if (!r.ok) continue;
      for (const it of r.items) {
        if (isSignableBy(p, it, t).signable) {
          count++;
          if (it.expiresAt && Date.parse(it.expiresAt) <= t.getTime() + 3600_000) expiringWithinHour++;
        }
      }
    }
    const unavailableApps = results.filter((r) => !r.ok).map((r) => r.app);
    const value: CountResult = {
      count,
      expiringWithinHour,
      partial: unavailableApps.length > 0,
      capped: results.some((r) => r.ok && r.nextCursor !== null),
      unavailableApps,
    };
    if (countCache.size >= COUNT_CACHE_MAX && !countCache.has(key)) {
      const oldest = countCache.keys().next().value as string | undefined;
      if (oldest !== undefined) countCache.delete(oldest);
    }
    countCache.set(key, { at: now(), value });
    return value;
  }

  return { listSource, getSourceItem, forwardSignoff, getKavachItem, countSignable };
}

export interface CountResult {
  count: number;
  expiringWithinHour: number;
  partial: boolean;
  capped: boolean;
  unavailableApps: SourceApp[];
}

export type Federation = ReturnType<typeof createFederation>;

function unavailable(code: "DELEGATION_UNAVAILABLE" | "SIGNOFF_APP_UNAVAILABLE"): Relay {
  return {
    status: 502,
    body: {
      error: code,
      message: code === "DELEGATION_UNAVAILABLE" ? "The platform could not issue a delegation token" : "The owning application is not reachable",
      statusCode: 502,
    },
  };
}
