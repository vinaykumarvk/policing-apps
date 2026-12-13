import Fastify, { FastifyInstance } from "fastify";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import compress from "@fastify/compress";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { registerForensicPlatformAuthMiddleware } from "./middleware/platform-auth";
import { registerAuditLogger } from "./middleware/audit-logger";
import { registerForensicAiSignoff, registerForensicDelegationAuth } from "./ai-signoff";
import { registerAuthRoutes } from "./routes/auth.routes";
import { registerCaseRoutes } from "./routes/case.routes";
import { registerEvidenceRoutes } from "./routes/evidence.routes";
import { registerImportRoutes } from "./routes/import.routes";
import { registerArtifactRoutes } from "./routes/artifact.routes";
import { registerFindingRoutes } from "./routes/finding.routes";
import { registerReportRoutes } from "./routes/report.routes";
import { registerTaskRoutes } from "./routes/task.routes";
import { registerAdminRoutes } from "./routes/admin.routes";
import { registerNotesRoutes } from "./routes/notes.routes";
import { registerNotificationRoutes } from "./routes/notification.routes";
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
import { registerAlertRuleRoutes } from "./routes/alert-rule.routes";
import { registerDrugClassifyRoutes } from "./routes/drug-classify.routes";
import { registerModelRoutes } from "./routes/model.routes";
import { registerDashboardRoutes } from "./routes/dashboard.routes";
import { registerDopamsSyncRoutes } from "./routes/dopams-sync.routes";
import { registerEntityOpsRoutes } from "./routes/entity-ops.routes";
import { registerDictionaryRoutes } from "./routes/dictionary.routes";
import { registerDataLifecycleRoutes } from "./routes/data-lifecycle.routes";
import { createConfigGovernanceRoutes, createIdempotencyMiddleware, parseTrustProxy, createPgRateLimitStore, isAuthStateUnavailable, sendAuthStateUnavailable, requestIdOptions, registerRequestIdEcho, setLogContext, registerPlatformAuth, registerStepUpEnforcement, registerHealthRoutes, registerOutboxSweepRoute, PLATFORM_PUBLIC_ROUTES, OUTBOX_SWEEP_PATH, type StepUpRule, type PushTokenVerifier, type SweepResult } from "@puda/api-core";
import { sweepOutbox } from "./services/event-relay";
import { isSignoffLimiter } from "@puda/ai-signoff";
import { query } from "./db";

/**
 * Forensic routes that require a step-up (ADR-006 D-P1-5) before execution: DELETE evidence, admin endpoints,
 * redaction-profile deletion, data-lifecycle actions. Enforced by api-core registerStepUpEnforcement (D-P3-2).
 */
const MFA_REQUIRED_PATTERNS: StepUpRule[] = [
  { method: "DELETE", pattern: /^\/api\/v1\/evidence\//, actionType: "evidence_delete" },
  // Report PUBLISH is checked inside the publish transaction (routes/report.routes.ts publishWithStepUp).
  { method: "POST", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "PUT", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "PATCH", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "DELETE", pattern: /^\/api\/v1\/admin\//, actionType: "admin_action" },
  { method: "DELETE", pattern: /^\/api\/v1\/redaction-profiles\//, actionType: "config_change" },
  { method: "POST", pattern: /^\/api\/v1\/data-lifecycle\//, actionType: "purge_approve" },
];

/** Event-route overrides (tests): environment and the OIDC token verifier of POST /internal/outbox/sweep. */
export interface ForensicEventOptions {
  env?: NodeJS.ProcessEnv;
  verifyToken?: PushTokenVerifier;
  /** sweep behind POST /internal/outbox/sweep (default: the in-process relay's sweepOutbox) */
  sweep?: () => Promise<SweepResult | null>;
}

export async function buildApp(
  logger: boolean | { level?: string; stream?: { write: (line: string) => void } } = true,
  events: ForensicEventOptions = {},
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
  await app.register(cors, { origin: allowedOrigins, credentials: true });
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
        title: "Forensic Lab API",
        description: "Digital forensic laboratory case management and analysis API.",
        version: "1.0.0",
      },
      tags: [
        { name: "health", description: "Health check endpoints" },
        { name: "auth", description: "Authentication and authorization" },
        { name: "cases", description: "Case management" },
        { name: "evidence", description: "Evidence management" },
        { name: "findings", description: "Findings management" },
        { name: "reports", description: "Report generation" },
        { name: "imports", description: "Data import" },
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
        { name: "entity-ops", description: "Entity merge and split operations" },
      ],
      components: {
        securitySchemes: {
          // ADR-006 D-P1-2: platform access token (at+jwt, aud forensic) in the pp_at_forensic cookie or as a bearer.
          cookieAuth: { type: "apiKey", in: "cookie", name: "pp_at_forensic" },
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

  // SU-DELEGATION-TOKEN createDelegationAuth (FR-012 §4.10): a platform delegation token is a credential on
  // /api/v1/ai-outputs* only and is verified BEFORE the access-token middleware (which then skips that request).
  registerForensicDelegationAuth(app);
  // ADR-006 D-P3-2: platform access tokens only (aud "forensic", pp_at_forensic cookie or Bearer); /health and /ready
  // public; D-P1-8 username-mapped actors. Then step-up (D-P1-5) on the forensic privileged routes.
  // ADR-006 D-P4-4: POST /internal/outbox/sweep authenticates its own OIDC token (public to the user-token hook).
  registerPlatformAuth(app, { audience: "forensic", queryFn: query, publicRoutes: [...PLATFORM_PUBLIC_ROUTES, OUTBOX_SWEEP_PATH] });
  registerStepUpEnforcement(app, MFA_REQUIRED_PATTERNS);
  registerForensicPlatformAuthMiddleware(app);
  registerAuditLogger(app);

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
  await registerCaseRoutes(app);
  await registerEvidenceRoutes(app);
  await registerImportRoutes(app);
  await registerArtifactRoutes(app);
  await registerFindingRoutes(app);
  await registerReportRoutes(app);
  await registerTaskRoutes(app);
  await app.register(registerAdminRoutes);
  await registerNotesRoutes(app);
  await registerNotificationRoutes(app);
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
  await registerAlertRuleRoutes(app);
  await registerDrugClassifyRoutes(app);
  await registerModelRoutes(app);
  await registerDashboardRoutes(app);
  await registerDopamsSyncRoutes(app);
  await registerEntityOpsRoutes(app);
  await registerDictionaryRoutes(app);
  await registerDataLifecycleRoutes(app);
  // FR-012 API-SIGN-001..006 (generic sign-off routes; the registry DB check runs in index.ts before listen)
  await registerForensicAiSignoff(app);

  // Config governance routes
  const registerConfigGovernanceRoutes = createConfigGovernanceRoutes({ queryFn: query });
  await registerConfigGovernanceRoutes(app);

  // ADR-006 D-P4-4 / R-P4-2: Cloud Scheduler sweeps the outbox (OIDC for INTERNAL_OIDC_AUDIENCE, never a user token)
  registerOutboxSweepRoute(app, {
    path: "/internal/outbox/sweep",
    audience: (events.env ?? process.env).INTERNAL_OIDC_AUDIENCE,
    ...(events.verifyToken ? { verifyToken: events.verifyToken } : {}),
    sweep: events.sweep ?? sweepOutbox,
  });

  return app;
}
