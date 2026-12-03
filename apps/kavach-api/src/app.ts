// kavach-api app factory (LLD FR-004 §4.4, D-4.17). P09 skeleton: session auth (FR-008/FR-015 §2.3a), audit hook
// (SU-AUDIT-WRITER), api-mode readiness. Domain routes of later phases register after the auth routes, in the order of
// FR-004 §4.4 step 3 (query, documents, images/config, map/alerts/dashboards, ai-signoff, evaluation, recommendations).
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createApp, createLlmProvider, logWarn, type AuditLogger, type AuthMiddleware, type LlmProvider, type NlQueryRouteDeps } from "@puda/api-core";
import { createJwksResolver, type JwksResolver } from "@policing-platform/authz";
import type { KavachConfig } from "./config";
import { createKavachPool, createQueryPool } from "./db";
import { createAuditWriter, registerAuditHook, type AuditWriter } from "./audit";
import { createDelegationStore, type DelegationStore } from "./auth/delegation-store";
import { createKavachSession, registerKavachAuth, type KavachSession } from "./auth/session";
import { registerKavachAuthRoutes } from "./routes/auth.routes";
import { apiReadiness, sqlCheck, type ReadinessCheck } from "./health/api-readiness";
import { createDictionaryService, type DictionaryService } from "./query/dictionary";
import { buildKavachNlDeps, type FewShotItem } from "./query/kavach-nl-deps";
import { initSqlParser } from "./query/sql-validator";
import { registerQueryRoutes } from "./routes/query.routes";

export interface KavachAppOverrides {
  now?: () => Date;
  logger?: boolean;
  kavachPool?: Pool;
  queryPool?: Pool;
  session?: KavachSession;
  delegationStore?: DelegationStore;
  jwks?: JwksResolver | null;
  /** extra readiness checks (later phases) */
  readinessChecks?: ReadinessCheck[];
  /** FR-004: gateway override (tests inject a stub provider; production uses the shared gateway) */
  llmProvider?: LlmProvider;
  /** FR-004: few-shot TUNING examples override (default prompts/fewshot/nl_to_sql.v1.json) */
  fewShot?: FewShotItem[];
}

/** Decorated on the app as `app.kavach` (FR-012 reads `delegationStore`; tests read the pools). */
export interface KavachAppContext {
  kavachPool: Pool;
  queryPool: Pool;
  session: KavachSession;
  delegationStore: DelegationStore;
  audit: AuditWriter;
  /** FR-004 */
  llm: LlmProvider;
  dictionary: DictionaryService;
  nlDeps: NlQueryRouteDeps;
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
  const session = overrides.session ?? createKavachSession({ now });
  const delegationStore = overrides.delegationStore ?? createDelegationStore({ now: () => now().getTime() });
  const jwks = overrides.jwks !== undefined ? overrides.jwks : jwksFromConfig(config);
  const audit = createAuditWriter((text, params) => kavachPool.query(text, params));
  const kavachQueryFn = (text: string, params?: unknown[]) => kavachPool.query(text, params);

  // FR-004 §4.4 steps 1-2: gateway, AST parser, live data dictionary (a failed first build fails closed, D-4.9)
  await initSqlParser();
  const llm = overrides.llmProvider ?? createLlmProvider({ queryFn: kavachQueryFn });
  const dictionary = createDictionaryService({ queryPool, ttlSeconds: config.dictionaryTtlSeconds, now: () => now().getTime() });
  await dictionary.refresh();
  const nlDeps = buildKavachNlDeps({
    kavachQueryFn, queryPool, llmProvider: llm, dictionary, statementTimeoutMs: () => config.queryStatementTimeoutMs,
    ...(overrides.fewShot ? { fewShot: overrides.fewShot } : {}),
  });

  // kavach session auth replaces api-core's DB-backed middleware (the kavach DB has no session tables).
  const authMiddleware = { register: (app: FastifyInstance) => registerKavachAuth(app, session) } as unknown as AuthMiddleware;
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
      fastifyOptions: { ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } },
      // BR-G3: no BlueOak-1.0.0 code in the production closure (the demo proxy compresses; no Swagger UI)
      compression: false,
      swaggerUi: false,
      domainRoutes: async (instance) => {
        await registerKavachAuthRoutes(instance, { session, delegationStore, jwks, pool: kavachPool, now });
        registerAuditHook(instance, audit);
        await registerQueryRoutes(instance, { nl: nlDeps, kavachQueryFn });
      },
    },
    overrides.logger ?? true,
  );

  app.decorate("kavach", { kavachPool, queryPool, session, delegationStore, audit, llm, dictionary, nlDeps });
  app.addHook("onClose", async () => {
    if (ownKavachPool) await kavachPool.end();
    if (ownQueryPool) await queryPool.end();
  });
  return app;
}
