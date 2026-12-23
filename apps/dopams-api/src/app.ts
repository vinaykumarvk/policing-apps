import Fastify, { FastifyInstance } from "fastify";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { registerDopamsPlatformAuthMiddleware } from "./middleware/platform-auth";
import { registerAuditLogger } from "./middleware/audit-logger";
import { registerAuthRoutes } from "./routes/auth.routes";
import { registerAlertRoutes } from "./routes/alert.routes";
import { registerLeadRoutes } from "./routes/lead.routes";
import { registerSubjectRoutes } from "./routes/subject.routes";
import { registerCaseRoutes } from "./routes/case.routes";
import { registerTaskRoutes } from "./routes/task.routes";
import { registerAdminRoutes } from "./routes/admin.routes";
import { registerNotesRoutes } from "./routes/notes.routes";
import { registerNotificationRoutes } from "./routes/notification.routes";
import { registerMemoRoutes } from "./routes/memo.routes";
import { registerConfigRoutes } from "./routes/config.routes";
import { registerOcrRoutes } from "./routes/ocr.routes";
import { registerClassifyRoutes } from "./routes/classify.routes";
import { registerSearchRoutes } from "./routes/search.routes";
import { registerExtractRoutes } from "./routes/extract.routes";
import { registerLegalRoutes } from "./routes/legal.routes";
import { registerTranslateRoutes } from "./routes/translate.routes";
import { registerNlQueryRoutes } from "./routes/nl-query.routes";
import { registerGraphRoutes } from "./routes/graph.routes";
import { registerGeofenceRoutes } from "./routes/geofence.routes";
import { registerDrugClassifyRoutes } from "./routes/drug-classify.routes";
import { registerModelRoutes } from "./routes/model.routes";
import { registerDashboardRoutes } from "./routes/dashboard.routes";
import { registerIngestionRoutes } from "./routes/ingestion.routes";
import { registerEcourtsRoutes } from "./routes/ecourts.routes";
import { registerUnocrossRoutes } from "./routes/unocross.routes";
import { registerMonthlyReportRoutes } from "./routes/monthly-report.routes";
import { registerDedupRoutes } from "./routes/dedup.routes";
import { registerTaxonomyRoutes } from "./routes/taxonomy.routes";
import { registerDossierRoutes } from "./routes/dossier.routes";
import { registerInterrogationRoutes } from "./routes/interrogation.routes";
import { registerJurisdictionRoutes } from "./routes/jurisdiction.routes";
import { registerWatchlistRoutes } from "./routes/watchlist.routes";
import { registerCdrRoutes } from "./routes/cdr.routes";
import { registerEvidenceRoutes } from "./routes/evidence.routes";
import { registerContentMonitoringRoutes } from "./routes/content-monitoring.routes";
import { registerAssertionConflictRoutes } from "./routes/assertion-conflict.routes";
import { registerAssertionRoutes } from "./routes/assertion.routes";
import { registerEntityRoutes } from "./routes/entity.routes";
import { registerEarlyWarningRoutes } from "./routes/early-warning.routes";
import { registerEscalationRoutes } from "./routes/escalation.routes";
import { registerPrivacyRoutes } from "./routes/privacy.routes";
import { registerSavedSearchRoutes } from "./routes/saved-search.routes";
import { registerSlangRoutes } from "./routes/slang.routes";
import { registerQueueRoutingRoutes } from "./routes/queue-routing.routes";
import { registerReportTemplateRoutes } from "./routes/report-template.routes";
import { registerReportGenerateRoutes } from "./routes/report-generate.routes";
import { createConfigGovernanceRoutes, createIdempotencyMiddleware, parseTrustProxy, createPgRateLimitStore, isAuthStateUnavailable, sendAuthStateUnavailable, requestIdOptions, registerRequestIdEcho, setLogContext, registerPlatformAuth, registerHealthRoutes, PLATFORM_PUBLIC_ROUTES, type EventTransport, type PushTokenVerifier } from "@puda/api-core";
import { isSignoffLimiter } from "@puda/ai-signoff";
import { pool, query } from "./db";
import { eventTransportKind, FINDING_PUSH_PATH, registerForensicFindingPush } from "./events/forensic-finding-consumer";
import { sweepOutbox } from "./events/event-relay";
import { registerOutboxSweepRoute } from "@puda/api-core";

/** Cloud Scheduler trigger for one outbox relay sweep (ADR-006 D-P4-4). */
export const OUTBOX_SWEEP_ROUTE = "/internal/outbox/sweep";
import { registerDopamsAiSignoff, registerDopamsDelegationAuth } from "./ai-signoff";


/** Event-runner overrides (tests): environment, push-token verifier and DLQ transport. */
export interface DopamsEventOptions {
  env?: NodeJS.ProcessEnv;
  verifyToken?: PushTokenVerifier;
  dlq?: EventTransport;
}

export async function buildApp(
  logger: boolean | { level?: string; stream?: { write: (line: string) => void } } = true,
  events: DopamsEventOptions = {},
): Promise<FastifyInstance> {
  const isTestRuntime = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
  const isProduction = process.env.NODE_ENV === "production";

  const rawAllowedOrigins = process.env.ALLOWED_ORIGINS;
  if (isProduction && !rawAllowedOrigins) {
    throw new Error("FATAL: ALLOWED_ORIGINS must be set in production (comma-separated list of allowed origins)");
  }
  const allowedOrigins = rawAllowedOrigins
    ? rawAllowedOrigins.split(",").map((o) => o.trim()).filter(Boolean)
    : isTestRuntime ? true : [];

  // Strict request validation (LLD FR-001 D-3): reject undeclared body fields instead of stripping them.
  // AM-P12-TRUSTPROXY: X-Forwarded-For is honoured only from the configured reverse proxy (TRUST_PROXY), so per-IP
  // login limits and audit IPs see the real client and a client-supplied header from anywhere else is ignored.
  // ADR-006 D-P2-7 / D-P7-1: request.id from a valid X-Request-Id or X-Correlation-Id (else generated); every reply
  // echoes both. The W3C traceparent is continued by the api-core telemetry preload (Dockerfile CMD --import
  // telemetry/register.js): each request is a SERVER span with correlation_id = request.id, logs carry trace_id / span_id.
  const app = Fastify({ logger, ...requestIdOptions, trustProxy: parseTrustProxy(process.env.TRUST_PROXY), bodyLimit: 10_485_760, ajv: { customOptions: { removeAdditional: false } } }); // 10 MB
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
  await app.register(compress, { global: true, threshold: 1024 });
  await app.register(cors, {
    origin: allowedOrigins,
    credentials: true,
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Idempotency-Key",
      "X-Platform-Launch",
      "X-Platform-Claims",
      "X-Platform-Claims-Verified",
      "X-Platform-Break-Glass",
      "X-Platform-Break-Glass-Until",
      "X-Platform-Break-Glass-Reason",
      "X-Correlation-ID",
    ],
  });
  await app.register(cookie);

  const globalRateLimitMax = Number.parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
  await app.register(rateLimit, {
    max: Number.isFinite(globalRateLimitMax) ? globalRateLimitMax : 100,
    timeWindow: process.env.RATE_LIMIT_WINDOW || "1 minute",
    // PPB-002 / P11 S4 (AM-PPB002): the sign-off limiters count in this app's DB (ai_signoff_rate_limit, ai-signoff
    // migration 004) across every api replica; every other limiter stays in process. A DB error → 503 (fail closed).
    store: createPgRateLimitStore({
      query: (text, params) => query(text, params as unknown[]),
      table: "ai_signoff_rate_limit",
      shared: isSignoffLimiter,
    }) as never,
  });

  // Apply stricter rate limits to mutation endpoints (POST/PUT/PATCH/DELETE).
  app.addHook("onRoute", (routeOptions) => {
    if (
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
        max: 30,
        timeWindow: "1 minute",
      };
    }
  });

  const docsEnabled = process.env.NODE_ENV !== "production";
  await app.register(swagger, {
    openapi: {
      info: {
        title: "DOPAMS API",
        description: "Drug Operations Planning, Analysis and Management System API.",
        version: "1.0.0",
      },
      tags: [
        { name: "health", description: "Health check endpoints" },
        { name: "auth", description: "Authentication and authorization" },
        { name: "alerts", description: "Alert management" },
        { name: "cases", description: "Case management" },
        { name: "leads", description: "Lead management" },
        { name: "subjects", description: "Subject management" },
        { name: "tasks", description: "Task management" },
        { name: "admin", description: "Administration" },
        { name: "notes", description: "Notes management" },
        { name: "notifications", description: "Notification management" },
        { name: "config", description: "Configuration management" },
        { name: "ocr", description: "Optical character recognition" },
        { name: "classify", description: "Content classification" },
        { name: "search", description: "Search operations" },
        { name: "extract", description: "Entity extraction" },
        { name: "legal", description: "Legal operations" },
        { name: "translate", description: "Translation services" },
        { name: "nl-query", description: "Natural language query" },
        { name: "graph", description: "Graph analysis" },
        { name: "geofence", description: "Geofence management" },
        { name: "drug-classify", description: "Drug classification" },
        { name: "models", description: "Model governance" },
        { name: "memo", description: "Memo management" },
        { name: "dedup", description: "Subject deduplication" },
        { name: "dossiers", description: "Intelligence dossier assembly and export" },
        { name: "interrogation", description: "Interrogation reports and report templates" },
        { name: "evidence", description: "Digital evidence chain of custody" },
        { name: "content-monitoring", description: "Cross-platform content monitoring" },
      ],
      components: {
        securitySchemes: {
          // ADR-006 D-P1-2: platform access token (at+jwt, aud dopams) in the pp_at_dopams cookie or as a bearer.
          cookieAuth: { type: "apiKey", in: "cookie", name: "pp_at_dopams" },
          accessToken: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "platform access token (at+jwt)" },
          delegationToken: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "platform delegation token; /api/v1/ai-outputs* only" },
        },
      },
    },
  });
  if (docsEnabled) {
    await app.register(swaggerUi, { routePrefix: "/docs" });
  }

  app.setErrorHandler((error, _request, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    const statusCode = err.statusCode || 500;
    // PPB-002: the shared rate-limit store failed — refuse with its own 503 (fail closed), not a generic 500
    if (isAuthStateUnavailable(err)) {
      app.log.error(err);
      return sendAuthStateUnavailable(reply);
    }
    if (statusCode >= 500) {
      app.log.error(err);
      return reply.code(500).send({ error: "INTERNAL_ERROR", message: "An unexpected error occurred", statusCode: 500 });
    }
    // Schema validation failures are VALIDATION_ERROR (error-taxonomy MAP strict_bodies, OI-10; LLD FR-001 §5).
    const code = err.code === "FST_ERR_VALIDATION" ? "VALIDATION_ERROR" : err.code || "ERROR";
    return reply.code(statusCode).send({ error: code, message: err.message, statusCode });
  });

  // SU-DELEGATION-TOKEN createDelegationAuth: platform delegation tokens on /api/v1/ai-outputs* only (before the
  // platform access-token middleware, which then skips requests it has authenticated).
  registerDopamsDelegationAuth(app);
  // ADR-006 D-P3-2: platform access tokens only (aud "dopams", pp_at_dopams cookie or Bearer); /health and /ready
  // public; D-P1-8 username-mapped actors. Sessions, refresh, logout and step-up live in platform-api.
  // ADR-006 D-P4-3 / R-P4-5: the Pub/Sub push route authenticates the push OIDC token itself (not a user token).
  // ADR-006 D-P4-4: POST /internal/outbox/sweep (Cloud Scheduler) checks its own OIDC token too.
  const pushPublic = eventTransportKind(events.env ?? process.env) === "pubsub" ? [FINDING_PUSH_PATH] : [];
  registerPlatformAuth(app, { audience: "dopams", queryFn: query, publicRoutes: [...PLATFORM_PUBLIC_ROUTES, OUTBOX_SWEEP_ROUTE, ...pushPublic] });
  registerDopamsPlatformAuthMiddleware(app);
  registerAuditLogger(app);

  // Idempotency middleware for write endpoints
  const idempotencyMiddleware = createIdempotencyMiddleware({ queryFn: query });
  idempotencyMiddleware.register(app);

  app.addHook("onRequest", async (request) => {
    setLogContext({ requestId: request.id });
  });

  app.addHook("onResponse", async (request, reply) => {
    setLogContext({ requestId: request.id });
    const duration = reply.elapsedTime;
    if (duration > 1000) {
      const { logWarn } = await import("@puda/api-core");
      logWarn("SLOW_REQUEST", { method: request.method, url: request.url, statusCode: reply.statusCode, durationMs: Math.round(duration) });
    }
  });

  // ADR-006 D-P3-3: /health and /ready (DB check) from api-core
  registerHealthRoutes(app, { dbQuery: () => query("SELECT 1") });

  await registerAuthRoutes(app);
  await registerAlertRoutes(app);
  await registerLeadRoutes(app);
  await registerSubjectRoutes(app);
  await registerCaseRoutes(app);
  await registerTaskRoutes(app);
  await app.register(registerAdminRoutes);
  await registerNotesRoutes(app);
  await registerNotificationRoutes(app);
  await registerMemoRoutes(app);
  await registerConfigRoutes(app);
  await registerOcrRoutes(app);
  await registerClassifyRoutes(app);
  await registerSearchRoutes(app);
  await registerExtractRoutes(app);
  await registerLegalRoutes(app);
  await registerTranslateRoutes(app);
  await registerNlQueryRoutes(app);
  await registerGraphRoutes(app);
  await registerGeofenceRoutes(app);
  await registerDrugClassifyRoutes(app);
  await registerModelRoutes(app);
  await registerDashboardRoutes(app);
  await registerIngestionRoutes(app);
  await registerEcourtsRoutes(app);
  await registerUnocrossRoutes(app);
  await registerMonthlyReportRoutes(app);
  await registerDedupRoutes(app);
  await registerTaxonomyRoutes(app);
  await registerDossierRoutes(app);
  await registerInterrogationRoutes(app);
  await registerJurisdictionRoutes(app);
  await registerWatchlistRoutes(app);
  await registerCdrRoutes(app);
  await registerEvidenceRoutes(app);
  await registerContentMonitoringRoutes(app);
  await registerAssertionConflictRoutes(app);
  await registerAssertionRoutes(app);
  await registerEntityRoutes(app);
  await registerEarlyWarningRoutes(app);
  await registerEscalationRoutes(app);
  await registerPrivacyRoutes(app);
  await registerSavedSearchRoutes(app);
  await registerSlangRoutes(app);
  await registerQueueRoutingRoutes(app);
  await registerReportTemplateRoutes(app);
  await registerReportGenerateRoutes(app);
  // FR-012: universal sign-off routes API-SIGN-001..006 with the DOPAMS legacyStateRegistry (FR-012-legacy §4.3).
  await registerDopamsAiSignoff(app);

  // Config governance routes (always available)
  const registerConfigGovernanceRoutes = createConfigGovernanceRoutes({ queryFn: query });
  await registerConfigGovernanceRoutes(app);

  // ADR-006 D-P4-3: EVENT_TRANSPORT=pubsub → forensic.finding.v1 arrives on the push route (OIDC, not a user token)
  const findingPush = registerForensicFindingPush(app, { pool, ...(events.env ? { env: events.env } : {}), ...(events.verifyToken ? { verifyToken: events.verifyToken } : {}), ...(events.dlq ? { dlq: events.dlq } : {}) });
  if (findingPush) app.addHook("onClose", async () => findingPush.close());

  // ADR-006 D-P4-4: one outbox relay sweep on demand (Google OIDC for INTERNAL_OIDC_AUDIENCE; 401 otherwise)
  registerOutboxSweepRoute(app, {
    path: OUTBOX_SWEEP_ROUTE,
    audience: (events.env ?? process.env).INTERNAL_OIDC_AUDIENCE,
    ...(events.verifyToken ? { verifyToken: events.verifyToken } : {}),
    sweep: sweepOutbox,
  });

  return app;
}
