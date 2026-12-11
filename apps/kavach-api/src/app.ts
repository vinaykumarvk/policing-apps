// kavach-api app factory (LLD FR-004 §4.4, D-4.17). Platform access-token auth (ADR-006 P1-06, auth/session.ts), audit hook
// (SU-AUDIT-WRITER), api-mode readiness. Domain routes of later phases register after the auth routes, in the order of
// FR-004 §4.4 step 3 (query, documents, images/config, map/alerts/dashboards, ai-signoff, evaluation, recommendations).
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createApp, createLlmProvider, createPgRateLimitStore, logWarn, registerOutboxSweepRoute, type AuditLogger, type AuthMiddleware, type LlmProvider, type NlQueryRouteDeps, type PushTokenVerifier, type SweepResult } from "@puda/api-core";
import { sweepOutbox } from "./events/outbox-relay";
import { createJwksResolver, type JwksResolver } from "@policing-platform/authz";
import type { KavachConfig } from "./config";
import { createKavachPool, createQueryPool } from "./db";
import { createAuditWriter, registerAuditHook, type AuditWriter } from "./audit";
import { createDelegationStore, type DelegationStore } from "./auth/delegation-store";
import { createKavachTokenAuth, registerKavachAuth, type KavachTokenAuth } from "./auth/session";
import { registerKavachAuthRoutes } from "./routes/auth.routes";
import { apiReadiness, sqlCheck, type ReadinessCheck } from "./health/api-readiness";
import { createDictionaryService, type DictionaryService } from "./query/dictionary";
import { buildKavachNlDeps, type FewShotItem } from "./query/kavach-nl-deps";
import { initSqlParser } from "./query/sql-validator";
import { registerQueryRoutes } from "./routes/query.routes";
import { buildHybridHooks } from "./query/hybrid";
import { registerDocumentRoutes } from "./routes/documents.routes";
import { registerImageRoutes } from "./routes/images.routes";
import { registerConfigRoutes } from "./routes/config.routes";
import { createObjectStore, type ObjectStore } from "./storage/object-store";
import { registerAiSignoffRoutes, type SignoffAuditEntry } from "@puda/ai-signoff";
import { createDelegationClient, type DelegationClient } from "./signoff/delegation-client";
import { createFederation, type Federation } from "./signoff/federation";
import { KAVACH_MODIFY_VALIDATORS } from "./signoff/modify-validators";
import { KAVACH_REGISTRY } from "./signoff/registry";
import { registerSignoffQueueRoutes, verifiedPrincipalOf } from "./routes/signoff-queue.routes";
import { registerEvaluationRoutes } from "./routes/evaluation.routes";
import { createKafka } from "@puda/api-integrations";
import { analyticsClientFromEnv, type AnalyticsClient } from "./analytics/client";
import { cctnsCrimeHeadSource, createCrimeHeadService, type CrimeHeadSource } from "./geo/crime-heads";
import { consumerLag } from "./health/readiness";
import { buildFirPushConsumer } from "./worker";
import { registerMapRoutes } from "./routes/map.routes";
import { registerKavachConfigRoutes } from "./routes/kavach-config.routes";
import { registerAlertRuleRoutes } from "./routes/alert-rules.routes";
import { registerAlertRoutes } from "./routes/alerts.routes";
import { registerDashboardRoutes } from "./routes/dashboards.routes";
import { registerAnalyticsReadRoutes } from "./routes/analytics-read.routes";
import { registerRecommendationRoutes } from "./routes/recommendations.routes";

export interface KavachAppOverrides {
  /** ADR-006 D-P4-4 POST /internal/outbox/sweep seams (audience default INTERNAL_OIDC_AUDIENCE, Google OIDC verifier, the relay) */
  outboxSweep?: { audience?: string | null; verifyToken?: PushTokenVerifier; sweep?: () => Promise<SweepResult | null> };
  now?: () => Date;
  logger?: boolean;
  kavachPool?: Pool;
  queryPool?: Pool;
  delegationStore?: DelegationStore;
  /**
   * PPB-002: rate-limit key namespace in kavach.rate_limit_counter. Every replica of a deployment MUST use the same
   * value (default "" — production never sets it). Tests that build many app instances on one database give each its
   * own namespace, and give two instances the same one to prove the counters are shared.
   */
  rateLimitNamespace?: string;
  /** platform JWKS for access-token verification (default from PLATFORM_TOKEN_PUBLIC_KEYS / PLATFORM_TOKEN_JWKS_URL) */
  jwks?: JwksResolver | null;
  /** extra readiness checks (later phases) */
  readinessChecks?: ReadinessCheck[];
  /** FR-004: gateway override (tests inject a stub provider; production uses the shared gateway) */
  llmProvider?: LlmProvider;
  /** FR-004: few-shot TUNING examples override (default prompts/fewshot/nl_to_sql.v1.json) */
  fewShot?: FewShotItem[];
  /** FR-005/006: object store override (tests inject an in-memory store; production uses MinIO, INT-MINIO) */
  objectStore?: ObjectStore;
  /** FR-012 federation test seams: platform exchange / owning-app fetch, app URLs, timeouts, clock */
  signoff?: {
    fetch?: typeof fetch;
    delegationClient?: DelegationClient;
    appUrls?: Partial<Record<"dopams" | "forensic" | "social-media", string>>;
    timeoutMs?: number;
    nowMs?: () => number;
  };
  /** FR-013: analytics AN-006 client override (tests inject a stub; production: ANALYTICS_URL + ANALYTICS_SERVICE_TOKEN) */
  analytics?: () => AnalyticsClient | null;
  /** FR-011 seams: AN-001 client (default from ANALYTICS_URL + ANALYTICS_SERVICE_TOKEN; null = analytics down),
   *  crime-head master source (default cctns.m_crime_head via the query pool), consumer lag (default from KAFKA_BROKERS) */
  fr011?: {
    analytics?: AnalyticsClient | null;
    crimeHeadSource?: CrimeHeadSource;
    consumerLag?: (() => Promise<{ consumerLagSeconds: number | null; dlqSize: number | null }>) | null;
  };
  /** ADR-006 D-P4-2 push-route seams (env, OIDC verifier, DLQ transport, worker pool, alert hook); default process.env */
  firPush?: Parameters<typeof buildFirPushConsumer>[1];
}

/** Decorated on the app as `app.kavach` (FR-012 reads `delegationStore`; tests read the pools). */
export interface KavachAppContext {
  kavachPool: Pool;
  queryPool: Pool;
  /** platform access-token verifier (audience kavach) */
  tokenAuth: KavachTokenAuth;
  delegationStore: DelegationStore;
  audit: AuditWriter;
  /** FR-004 */
  llm: LlmProvider;
  dictionary: DictionaryService;
  nlDeps: NlQueryRouteDeps;
  /** FR-005/006 object store (documents + images buckets) */
  store: ObjectStore;
  /** FR-012 federated sign-off queue (countSignable is read by the FR-011 dashboard tile) */
  federation: Federation;
  delegationClient: DelegationClient;
}

declare module "fastify" {
  interface FastifyInstance {
    kavach: KavachAppContext;
  }
}

/** PLATFORM_TOKEN_PUBLIC_KEYS wins, else PLATFORM_TOKEN_JWKS_URL (https outside development/test, AM-015-3). */
export function jwksFromConfig(config: KavachConfig): JwksResolver | null {
  return createJwksResolver({
    publicKeysJson: config.platformTokenPublicKeys,
    jwksUrl: config.platformTokenJwksUrl,
    cacheSeconds: config.platformTokenJwksCacheSeconds,
    nodeEnv: config.nodeEnv,
  });
}

/** `app.close()` also ends the pools this factory created (injected pools are left to their owner). */
export async function buildKavachApp(config: KavachConfig, overrides: KavachAppOverrides = {}): Promise<FastifyInstance> {
  const now = overrides.now ?? (() => new Date());
  const ownKavachPool = !overrides.kavachPool;
  const ownQueryPool = !overrides.queryPool;
  const kavachPool = overrides.kavachPool ?? createKavachPool(config.kavachDatabaseUrl);
  const queryPool = overrides.queryPool ?? createQueryPool(config.queryDatabaseUrl);
  const delegationStore = overrides.delegationStore ?? createDelegationStore({ now: () => now().getTime() });
  // PPB-002 (AM-PPB002): rate-limit counters live in the kavach DB, shared by every api replica
  const rateLimitStore = createPgRateLimitStore({
    query: (text, params) => kavachPool.query(text, params),
    table: "kavach.rate_limit_counter",
    namespace: overrides.rateLimitNamespace ?? "",
    onCleanupError: (err) => logWarn("rate_limit_counter cleanup failed", { error: (err as Error).message }),
  });
  const jwks = overrides.jwks !== undefined ? overrides.jwks : jwksFromConfig(config);
  // D-P1-1: only platform access tokens for audience kavach (production without a JWKS refuses to start)
  const tokenAuth = createKavachTokenAuth({ jwks, now, nodeEnv: config.nodeEnv });
  // ADR-006 D-P4-4: each audit row and its audit.event.v1 (kavach.event_outbox) in one transaction
  const audit = createAuditWriter(kavachPool);
  const kavachQueryFn = (text: string, params?: unknown[]) => kavachPool.query(text, params);

  // FR-004 §4.4 steps 1-2: gateway, AST parser, live data dictionary (a failed first build fails closed, D-4.9)
  await initSqlParser();
  const llm = overrides.llmProvider ?? createLlmProvider({ queryFn: kavachQueryFn });
  const dictionary = createDictionaryService({
    queryPool, ttlSeconds: config.dictionaryTtlSeconds, now: () => now().getTime(),
    ...(config.dictionaryMasterTables ? { masterTables: config.dictionaryMasterTables } : {}),
  });
  await dictionary.refresh();
  const store = overrides.objectStore ?? createObjectStore();
  const nlDeps = buildKavachNlDeps({
    kavachQueryFn, queryPool, llmProvider: llm, dictionary, statementTimeoutMs: () => config.queryStatementTimeoutMs,
    ...(overrides.fewShot ? { fewShot: overrides.fewShot } : {}),
    // FR-005: routing rule, hybrid retrieval and docs answers in the one pipeline
    hybrid: buildHybridHooks({ kavachPool, llm, dictionary: () => dictionary.get() }),
    // AM-NFR1-ROWSFIRST (proposed): SQL rows first, explanation after (KAVACH_ROWS_FIRST, default off)
    rowsFirst: config.rowsFirst === true,
  });
  let federation: Federation | null = null;
  let delegationClient: DelegationClient | null = null;

  // platform access-token auth replaces api-core's DB-backed middleware (the kavach DB holds no auth state).
  const authMiddleware = { register: (app: FastifyInstance) => registerKavachAuth(app, tokenAuth) } as unknown as AuthMiddleware;
  // Audit goes to kavach.audit_event through registerAuditHook (SU-AUDIT-WRITER), not api-core's audit_log logger.
  const auditLogger = { register: () => undefined } as unknown as AuditLogger;

  const readiness = apiReadiness([
    sqlCheck("db", () => kavachPool.query("SELECT 1")),
    sqlCheck("cctns_query_db", () => queryPool.query("SELECT 1")),
    {
      name: "dictionary",
      critical: true,
      run: async () => {
        const st = dictionary.state();
        if (st.state === "ready") return "up";
        if (st.state === "building" && st.builtAt) return "up";
        return "down";
      },
    },
    // FR-004 §4.6 / FR-005 §4.6: both MinIO buckets reachable (critical)
    { name: "object_store", critical: true, run: () => store.check() },
    { name: "llm_gateway", critical: false, run: async () => ((await llm.getActiveProvider()).available ? "up" : "down") },
    ...(overrides.readinessChecks ?? []),
  ], () => {
    const st = dictionary.state();
    return { dictionary: { state: st.state, builtAt: st.builtAt ?? null, problems: st.problems } };
  });

  const app = await createApp(
    {
      apiTitle: "KAVACH API",
      apiDescription: "AP KAVACH crime analytics, CCTNS query and AI sign-off API",
      authMiddleware,
      auditLogger,
      dbQueryFn: () => kavachPool.query("SELECT 1"),
      logWarnFn: logWarn,
      readiness,
      // VAL-POLICY: strict bodies — unknown properties are rejected, never silently stripped or coerced
      // AM-P12-TRUSTPROXY: honour X-Forwarded-For only from the configured proxy (per-IP sign-in limit + audit IP)
      fastifyOptions: { ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }, trustProxy: config.trustProxy ?? false },
      // BR-G3: no BlueOak-1.0.0 code in the production closure (the demo proxy compresses; no Swagger UI)
      compression: false,
      swaggerUi: false,
      // PPB-002: every kavach-api limiter (global, mutation, query, images, sign-off) counts across replicas
      rateLimitStore,
      domainRoutes: async (instance) => {
        // FR-012 §5.1: per-app delegation tokens via the platform exchange (INT-PLATFORM-DELEGATION)
        const sig = overrides.signoff ?? {};
        delegationClient =
          sig.delegationClient ??
          createDelegationClient(
            { platformApiUrl: config.platformApiUrl, clientId: config.kavachServiceClientId, clientSecret: config.kavachServiceClientSecret },
            instance.log,
            { ...(sig.fetch ? { fetch: sig.fetch } : {}), ...(sig.nowMs ? { now: sig.nowMs } : {}) },
          );
        const dc = delegationClient;
        await registerKavachAuthRoutes(instance, { delegationStore });
        registerAuditHook(instance, audit);
        await registerQueryRoutes(instance, { nl: nlDeps, kavachQueryFn });
        // FR-005 documents, FR-006 images + client config (FR-004 §4.4 step 3 order)
        await registerDocumentRoutes(instance, { kavachPool, store, llm });
        await registerImageRoutes(instance, { kavachPool, store, llm, policy: config.imagePolicy, now });
        await registerConfigRoutes(instance, { llm, policy: config.imagePolicy });
        // FR-004 §4.4 step 3 order: … ai-signoff (FR-012): generic routes (API-SIGN-001..005) + the federated queue
        const options = { modifyValidators: { ...KAVACH_MODIFY_VALIDATORS } };
        await registerAiSignoffRoutes(instance, {
          app: "kavach",
          pool: kavachPool,
          legacyStateRegistry: KAVACH_REGISTRY,
          options,
          principalOf: verifiedPrincipalOf,
          // the database part of the registry check runs in index.ts before listen (no DB needed to build the app)
          checkRegistryAtStartup: false,
          audit: async (e: SignoffAuditEntry) => audit({ ...e }),
        });
        federation = createFederation({
          kavachPool,
          delegation: dc,
          appUrls: sig.appUrls ?? {
            ...(config.dopamsApiUrl ? { dopams: config.dopamsApiUrl } : {}),
            ...(config.forensicApiUrl ? { forensic: config.forensicApiUrl } : {}),
            ...(config.socialMediaApiUrl ? { "social-media": config.socialMediaApiUrl } : {}),
          },
          ...(sig.timeoutMs ? { timeoutMs: sig.timeoutMs } : {}),
          ...(sig.fetch ? { fetch: sig.fetch } : {}),
          ...(sig.nowMs ? { now: sig.nowMs } : {}),
          log: instance.log,
        });
        await registerSignoffQueueRoutes(instance, { kavachPool, federation, delegationStore, options });
        // FR-004 §4.4 step 3 order: … evaluation (FR-013, API-KAV-EVAL-001..006)
        await registerEvaluationRoutes(instance, { kavachPool, ...(overrides.analytics ? { analytics: overrides.analytics } : {}) });

        // FR-011 (LLD §5–§9): map, configuration reads, alert rules, alerts, dashboards, trends / anomalies
        const f11 = overrides.fr011 ?? {};
        const analytics = f11.analytics !== undefined ? f11.analytics : analyticsClientFromEnv();
        const crimeHeads = createCrimeHeadService(f11.crimeHeadSource ?? cctnsCrimeHeadSource(queryPool), config.dictionaryTtlSeconds, () => now().getTime());
        let lag = f11.consumerLag !== undefined ? f11.consumerLag : null;
        if (f11.consumerLag === undefined && process.env.KAFKA_BROKERS) {
          const kafka = createKafka(process.env, { connectionTimeout: 1500, retry: { retries: 0 } });
          const group = process.env.KAFKA_CONSUMER_GROUP || "kavach-enrichment";
          lag = () => consumerLag(kafka, kavachPool, group);
        }
        await registerMapRoutes(instance, { pool: kavachPool, analytics, consumerLag: lag, now });
        await registerKavachConfigRoutes(instance, { pool: kavachPool, crimeHeads });
        await registerAlertRuleRoutes(instance, { pool: kavachPool, crimeHeads });
        await registerAlertRoutes(instance, { pool: kavachPool });
        await registerDashboardRoutes(instance, { pool: kavachPool, federation, delegationStore, now });
        await registerAnalyticsReadRoutes(instance, { pool: kavachPool, crimeHeads, now });
        // FR-014 (LLD §5, FR-004 §4.4 step 3 order: … recommendations): API-KAV-REC-001..004 over AN-005
        await registerRecommendationRoutes(instance, { pool: kavachPool, analytics: () => analytics, now });
        // ADR-006 D-P4-2: EVENT_TRANSPORT=pubsub → cctns.fir.v1 arrives on the push route (worker database login)
        const push = buildFirPushConsumer(instance, overrides.firPush ?? {});
        if (push) instance.addHook("onClose", async () => push.close());
        // ADR-006 D-P4-4: Cloud Scheduler outbox sweep (Google OIDC for INTERNAL_OIDC_AUDIENCE; public to the user-token hook)
        const os = overrides.outboxSweep ?? {};
        registerOutboxSweepRoute(instance, {
          path: "/internal/outbox/sweep",
          audience: os.audience !== undefined ? os.audience : process.env.INTERNAL_OIDC_AUDIENCE,
          ...(os.verifyToken ? { verifyToken: os.verifyToken } : {}),
          sweep: os.sweep ?? sweepOutbox,
        });
      },
    },
    overrides.logger ?? true,
  );

  app.decorate("kavach", {
    kavachPool,
    queryPool,
    tokenAuth,
    delegationStore,
    audit,
    llm,
    dictionary,
    nlDeps,
    store,
    federation: federation as unknown as Federation,
    delegationClient: delegationClient as unknown as DelegationClient,
  });
  app.addHook("onClose", async () => {
    if (ownKavachPool) await kavachPool.end();
    if (ownQueryPool) await queryPool.end();
  });
  return app;
}
