/**
 * CCTNS simulator REST server (LLD FR-003). Own Fastify instance (D-1, not api-core createApp): OAuth2 client
 * credentials, FIR search/detail, person search, changed-since feed, health/ready, fault injection.
 * Logs never contain tokens, secrets or Authorization headers (§9).
 */
import Fastify, { FastifyInstance, FastifyServerOptions } from "fastify";
import helmet from "@fastify/helmet";
import type pg from "pg";
import { loadConfig, SimConfig } from "./config";
import { createPool } from "./db";
import { cctnsError, isDbDown } from "./errors";
import { describeFaults, faultHook } from "./faults";
import { activeCache, getDummyHash, seedClients } from "./oauth/client-store";
import { RateLimiter, requireScope } from "./oauth/require-scope";
import { tokenRoutes } from "./oauth/routes";
import { changeRoutes } from "./routes/changes";
import { firRoutes } from "./routes/firs";
import { healthRoutes } from "./routes/health";
import { personRoutes } from "./routes/persons";

export interface ServerDeps {
  config: SimConfig;
  pool?: pg.Pool;
  now?: () => Date;
  rand?: () => number;
  rateLimitMax?: number;
  activeCacheTtlMs?: number;
  logger?: FastifyServerOptions["logger"];
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const cfg = deps.config;
  const pool = deps.pool ?? createPool(cfg.databaseUrl);
  const app = Fastify({
    logger: deps.logger ?? { level: "info", redact: ["req.headers.authorization", "req.headers.cookie"] },
    requestIdHeader: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: true, useDefaults: true, allErrors: false } },
  });
  app.decorate("pool", pool);
  await app.register(helmet, { contentSecurityPolicy: false, global: true });

  app.addHook("onRequest", faultHook(cfg.faults, deps.now, deps.rand));
  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Request-Id", String(req.id));
    return payload;
  });
  app.addHook("onResponse", async (req, reply) => {
    req.log.info({ requestId: req.id, clientId: req.clientId ?? null, route: req.routeOptions?.url ?? null, status: reply.statusCode, durationMs: Math.round(reply.elapsedTime), faultInjected: req.faultInjected ?? "none" }, "cctns request");
  });

  app.setErrorHandler((err, req, reply) => {
    const e = err as { validation?: unknown; code?: string; statusCode?: number; message?: string; validationContext?: string };
    if (e.validation || e.code === "FST_ERR_VALIDATION") {
      const first = Array.isArray(e.validation) ? (e.validation[0] as { instancePath?: string; keyword?: string; params?: Record<string, unknown> }) : undefined;
      const field = first?.params?.additionalProperty ?? first?.params?.missingProperty ?? (first?.instancePath ?? "").replace(/^\//, "");
      return cctnsError(reply, 400, "VALIDATION_ERROR", e.message ?? "invalid request", { details: { field: String(field || e.validationContext || ""), rule: String(first?.keyword ?? "schema") } });
    }
    if (isDbDown(err)) {
      req.log.warn({ requestId: req.id }, "database unavailable");
      return cctnsError(reply, 503, "CCTNS_UNAVAILABLE", "CCTNS is temporarily unavailable", { headers: { "Retry-After": "5" } });
    }
    if (e.statusCode === 400 || e.statusCode === 413 || e.statusCode === 415) {
      return cctnsError(reply, 400, "VALIDATION_ERROR", "invalid request", { details: { field: "", rule: String(e.code ?? "request") } });
    }
    req.log.error({ requestId: req.id, err: { message: e.message, code: e.code } }, "unhandled error");
    return cctnsError(reply, 500, "INTERNAL_ERROR", "Internal server error");
  });
  app.setNotFoundHandler((_req, reply) => cctnsError(reply, 404, "NOT_FOUND", "Route not found"));

  await getDummyHash(); // unknown clients pay exactly one scrypt verification, like known ones (TC-004)
  const limiter = new RateLimiter(deps.rateLimitMax ?? 600);
  const isActive = activeCache(pool, deps.activeCacheTtlMs ?? 30000);
  const guardDeps = { secret: cfg.tokenSecret, isActive, limiter };
  await app.register(async (scope) => tokenRoutes(scope, { pool, secret: cfg.tokenSecret, ttlSeconds: cfg.tokenTtlSeconds, limiter }));
  await app.register(async (scope) => firRoutes(scope, { pool, guard: requireScope(guardDeps, "cctns.fir.read") }));
  await app.register(async (scope) => personRoutes(scope, { pool, guard: requireScope(guardDeps, "cctns.person.read") }));
  await app.register(async (scope) => changeRoutes(scope, { pool, guard: requireScope(guardDeps, "cctns.changes.read") }));
  await app.register(async (scope) => healthRoutes(scope, { pool }));

  // CCTNS_SIM_CLIENTS -> cctns_api.oauth_client (clients missing from the env become inactive). Tolerates a DB that
  // is down at startup (the API then answers 503 and /ready reports down).
  try {
    await seedClients(pool, cfg.clients);
  } catch (e) {
    if (!isDbDown(e)) throw e;
    app.log.warn("database unavailable at startup: client store not seeded");
  }
  app.addHook("onClose", async () => {
    if (!deps.pool) await pool.end().catch(() => undefined);
  });
  app.log.info({ faults: describeFaults(cfg.faults), clients: cfg.clients.map((c) => c.client_id), tokenTtlSeconds: cfg.tokenTtlSeconds }, "cctns-simulator configured");
  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    pool: pg.Pool;
  }
}

export async function main(): Promise<void> {
  let config: SimConfig;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const app = await buildServer({ config });
  await app.listen({ port: config.port, host: "0.0.0.0" });
  const shutdown = async () => {
    const t = setTimeout(() => process.exit(1), config.shutdownTimeoutMs);
    t.unref();
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`FATAL: ${(e as Error).message}`);
    process.exit(1);
  });
}
