import Fastify, { FastifyInstance, FastifyRequest, FastifyServerOptions } from "fastify";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import { setLogContext } from "./logging/log-context";
import { registerRequestIdEcho, requestIdOptions } from "./request-id";
/** The service's authentication hook (createPlatformTokenAuth for the domain APIs, ADR-006 P1-04). */
export interface AuthMiddleware {
  register: (app: FastifyInstance) => void;
}
import type { AuditLogger } from "./middleware/audit-logger";
import { isAuthStateUnavailable, sendAuthStateUnavailable } from "./security/pg-rate-limit-store";
import { registerHealthRoutes } from "./routes/health-routes";

export interface SwaggerTag {
  name: string;
  description: string;
}

export interface AppBuilderConfig {
  apiTitle: string;
  apiDescription: string;
  apiVersion?: string;
  swaggerTags?: SwaggerTag[];
  authMiddleware: AuthMiddleware;
  auditLogger: AuditLogger;
  dbQueryFn: () => Promise<{ rows: any[] }>;
  logWarnFn: (message: string, fields?: Record<string, unknown>) => void;
  domainRoutes: (app: FastifyInstance) => Promise<void>;
  /**
   * Optional readiness composition (LLD FR-004 §4.5). When set, `/ready` replies with its status and body;
   * when absent, the existing DB-only check is used unchanged.
   */
  readiness?: () => Promise<{ httpStatus: 200 | 503; body: Record<string, unknown> }>;
  /** Optional Fastify server options merged into the factory call (e.g. ajv customOptions). */
  fastifyOptions?: Partial<FastifyServerOptions>;
  /**
   * Response compression via @fastify/compress (default true). The plugin is loaded on demand: services that run
   * behind a compressing reverse proxy pass false and need not ship it (kavach-api: its production closure must stay
   * inside the dependency-register licence allow-list, BR-G3 — @fastify/compress pulls BlueOak-1.0.0 packages).
   */
  compression?: boolean;
  /** Swagger UI at /docs outside production via @fastify/swagger-ui (default true; loaded on demand, same reason). */
  swaggerUi?: boolean;
  /**
   * PPB-002 (AM-PPB002): @fastify/rate-limit `store` constructor (createPgRateLimitStore) so every limiter counts across
   * replicas. Absent → the plugin's in-process store (one replica only).
   */
  rateLimitStore?: unknown;
  /**
   * CORS origins, overriding ALLOWED_ORIGINS. A service with no browser client (case-fir, ADR-006 P4-02) passes [] so
   * production does not require ALLOWED_ORIGINS. Absent → ALLOWED_ORIGINS as before.
   */
  allowedOrigins?: string[];
}

/**
 * Rate-limit key: the verified user when the request carries one, else the client IP. Behind Cloud Run (and the
 * platform-web edge) every caller reaches the service from the proxy's address, so a per-IP key put all officers in
 * one shared budget. request.authUser is set only by the auth middleware's onRequest hook after the platform token is
 * verified, and that app-level hook runs before the limiter's route-level hook, so a client cannot pick its own key.
 */
export function rateLimitKey(request: FastifyRequest): string {
  const userId = (request as FastifyRequest & { authUser?: { userId?: unknown } }).authUser?.userId;
  return typeof userId === "string" && userId ? `user:${userId}` : `ip:${request.ip}`;
}

export async function createApp(config: AppBuilderConfig, logger = true): Promise<FastifyInstance> {
  const {
    apiTitle,
    apiDescription,
    apiVersion = "1.0.0",
    swaggerTags = [],
    authMiddleware,
    auditLogger,
    dbQueryFn,
    logWarnFn,
    domainRoutes,
    readiness,
    fastifyOptions,
    compression = true,
    swaggerUi = true,
    rateLimitStore,
    allowedOrigins: fixedOrigins,
  } = config;

  const isTestRuntime = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
  const isProduction = process.env.NODE_ENV === "production";

  const rawAllowedOrigins = process.env.ALLOWED_ORIGINS;
  if (!fixedOrigins && isProduction && !rawAllowedOrigins) {
    throw new Error("FATAL: ALLOWED_ORIGINS must be set in production (comma-separated list of allowed origins)");
  }
  const allowedOrigins = fixedOrigins
    ? fixedOrigins
    : rawAllowedOrigins
      ? rawAllowedOrigins.split(",").map((o) => o.trim()).filter(Boolean)
      : isTestRuntime ? true : [];

  // ADR-006 D-P2-7 / D-P7-1: request.id from a valid inbound X-Request-Id or X-Correlation-Id (else generated); every
  // reply echoes both. The W3C traceparent is continued by the telemetry preload (telemetry/register.ts, the
  // "@opentelemetry/sdk-node" SDK): each request is a SERVER span with correlation_id = request.id, and request log lines
  // carry trace_id / span_id (pino instrumentation; logInfo/logWarn/logError through telemetryLogFields).
  const app = Fastify({ logger, bodyLimit: 10_485_760, ...requestIdOptions, ...(fastifyOptions ?? {}) } as FastifyServerOptions);
  registerRequestIdEcho(app);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
  });
  if (compression) {
    const { default: compress } = await import("@fastify/compress");
    await app.register(compress, { global: true, threshold: 1024 });
  }
  await app.register(cors, { origin: allowedOrigins, credentials: true });
  await app.register(cookie);

  // Stricter rate limits for mutation endpoints. Registered BEFORE @fastify/rate-limit: the plugin reads
  // routeOptions.config.rateLimit in its own onRoute hook, and onRoute hooks run in registration order, so a hook added
  // after the plugin set the 30/min config too late and every mutation fell back to the global 100/min.
  // RATE_LIMIT_MUTATION_MAX (default 30) mirrors RATE_LIMIT_MAX: functional test suites that stub RATE_LIMIT_MAX high
  // stub this too; the limiter itself is proven in rate-limit-scoping.test.ts at the default.
  const mutationRateLimitEnv = Number.parseInt(process.env.RATE_LIMIT_MUTATION_MAX || "30", 10);
  const mutationRateLimitMax = Number.isFinite(mutationRateLimitEnv) && mutationRateLimitEnv > 0 ? mutationRateLimitEnv : 30;
  app.addHook("onRoute", (routeOptions) => {
    // config.rateLimit === false: the route opts out of every limiter (OIDC-authenticated machine routes, whose callers
    // share the proxy's IP and pace themselves: Pub/Sub push, Cloud Scheduler triggers)
    if (
      (routeOptions.config as { rateLimit?: unknown } | undefined)?.rateLimit === false ||
      routeOptions.config?.rateLimit ||
      routeOptions.url === "/health" ||
      routeOptions.url === "/ready"
    ) {
      return;
    }
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    const isMutation = methods.some((m: string) =>
      ["POST", "PUT", "PATCH", "DELETE"].includes(m),
    );
    if (isMutation) {
      routeOptions.config = routeOptions.config || {};
      (routeOptions.config as Record<string, unknown>).rateLimit = {
        max: mutationRateLimitMax,
        timeWindow: "1 minute",
      };
    }
  });

  const globalRateLimitMax = Number.parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
  await app.register(rateLimit, {
    max: Number.isFinite(globalRateLimitMax) ? globalRateLimitMax : 100,
    timeWindow: process.env.RATE_LIMIT_WINDOW || "1 minute",
    ...(rateLimitStore ? { store: rateLimitStore as never } : {}),
    keyGenerator: rateLimitKey,
  });

  const docsEnabled = process.env.NODE_ENV !== "production";
  await app.register(swagger, {
    openapi: {
      info: {
        title: apiTitle,
        description: apiDescription,
        version: apiVersion,
      },
      tags: [
        { name: "health", description: "Health check endpoints" },
        { name: "auth", description: "Authentication and authorization" },
        ...swaggerTags,
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
    },
  });
  if (docsEnabled && swaggerUi) {
    const { default: swaggerUiPlugin } = await import("@fastify/swagger-ui");
    await app.register(swaggerUiPlugin, { routePrefix: "/docs" });
  }

  app.setErrorHandler((error, _request, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    const statusCode = err.statusCode || 500;
    // PPB-002: the shared auth state store failed — refuse with its own 503 (fail closed), not a generic 500
    if (isAuthStateUnavailable(err)) {
      app.log.error(err);
      return sendAuthStateUnavailable(reply);
    }
    if (statusCode >= 500) {
      app.log.error(err);
      return reply.code(500).send({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
    }
    // Schema validation failures are VALIDATION_ERROR (error-taxonomy MAP strict_bodies; same mapping as the domain apps)
    const code = err.code === "FST_ERR_VALIDATION" ? "VALIDATION_ERROR" : err.code || "ERROR";
    return reply.code(statusCode).send({ error: code, message: err.message, statusCode });
  });

  authMiddleware.register(app);
  auditLogger.register(app);

  app.addHook("onRequest", async (request) => {
    setLogContext({ requestId: request.id });
  });

  app.addHook("onResponse", async (request, reply) => {
    setLogContext({ requestId: request.id });
    const duration = reply.elapsedTime;
    const stays = (request.routeOptions?.config as { staysOpen?: boolean } | undefined)?.staysOpen; // a stream is meant to last
    if (duration > 1000 && !stays) {
      logWarnFn("SLOW_REQUEST", { method: request.method, url: request.url, statusCode: reply.statusCode, durationMs: Math.round(duration) });
    }
  });

  // ADR-006 D-P3-3: /health and /ready (PPB-002 in-process probe limiter) from registerHealthRoutes
  registerHealthRoutes(app, { dbQuery: dbQueryFn, readiness });

  await domainRoutes(app);

  return app;
}
