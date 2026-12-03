// kavach-api app factory (LLD FR-004 §4.4, D-4.17). P09 skeleton: session auth (FR-008/FR-015 §2.3a), audit hook
// (SU-AUDIT-WRITER), api-mode readiness. Domain routes of later phases register after the auth routes, in the order of
// FR-004 §4.4 step 3 (query, documents, images/config, map/alerts/dashboards, ai-signoff, evaluation, recommendations).
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createApp, logWarn, type AuditLogger, type AuthMiddleware } from "@puda/api-core";
import { createJwksResolver, type JwksResolver } from "@policing-platform/authz";
import type { KavachConfig } from "./config";
import { createKavachPool, createQueryPool } from "./db";
import { createAuditWriter, registerAuditHook, type AuditWriter } from "./audit";
import { createDelegationStore, type DelegationStore } from "./auth/delegation-store";
import { createKavachSession, registerKavachAuth, type KavachSession } from "./auth/session";
import { registerKavachAuthRoutes } from "./routes/auth.routes";
import { apiReadiness, sqlCheck, type ReadinessCheck } from "./health/api-readiness";
import { registerAiSignoffRoutes, type SignoffAuditEntry } from "@puda/ai-signoff";
import { createDelegationClient, type DelegationClient } from "./signoff/delegation-client";
import { createFederation, type Federation } from "./signoff/federation";
import { KAVACH_MODIFY_VALIDATORS } from "./signoff/modify-validators";
import { KAVACH_REGISTRY } from "./signoff/registry";
import { registerSignoffQueueRoutes, verifiedPrincipalOf } from "./routes/signoff-queue.routes";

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
  /** FR-012 federation test seams: platform exchange / owning-app fetch, app URLs, timeouts, clock */
  signoff?: {
    fetch?: typeof fetch;
    delegationClient?: DelegationClient;
    appUrls?: Partial<Record<"dopams" | "forensic" | "social-media", string>>;
    timeoutMs?: number;
    nowMs?: () => number;
  };
}

/** Decorated on the app as `app.kavach` (FR-012 reads `delegationStore`; tests read the pools). */
export interface KavachAppContext {
  kavachPool: Pool;
  queryPool: Pool;
  session: KavachSession;
  delegationStore: DelegationStore;
  audit: AuditWriter;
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
  const session = overrides.session ?? createKavachSession({ now });
  const delegationStore = overrides.delegationStore ?? createDelegationStore({ now: () => now().getTime() });
  const jwks = overrides.jwks !== undefined ? overrides.jwks : jwksFromConfig(config);
  const audit = createAuditWriter((text, params) => kavachPool.query(text, params));
  let federation: Federation | null = null;
  let delegationClient: DelegationClient | null = null;

  // kavach session auth replaces api-core's DB-backed middleware (the kavach DB has no session tables).
  const authMiddleware = { register: (app: FastifyInstance) => registerKavachAuth(app, session) } as unknown as AuthMiddleware;
  // Audit goes to kavach.audit_event through registerAuditHook (SU-AUDIT-WRITER), not api-core's audit_log logger.
  const auditLogger = { register: () => undefined } as unknown as AuditLogger;

  const readiness = apiReadiness([
    sqlCheck("db", () => kavachPool.query("SELECT 1")),
    sqlCheck("cctns_query_db", () => queryPool.query("SELECT 1")),
    ...(overrides.readinessChecks ?? []),
  ]);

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
        await registerKavachAuthRoutes(instance, { session, delegationStore, jwks, pool: kavachPool, now, onLogout: (u) => dc.forget(u) });
        registerAuditHook(instance, audit);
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
      },
    },
    overrides.logger ?? true,
  );

  app.decorate("kavach", {
    kavachPool,
    queryPool,
    session,
    delegationStore,
    audit,
    federation: federation as unknown as Federation,
    delegationClient: delegationClient as unknown as DelegationClient,
  });
  app.addHook("onClose", async () => {
    if (ownKavachPool) await kavachPool.end();
    if (ownQueryPool) await queryPool.end();
  });
  return app;
}
