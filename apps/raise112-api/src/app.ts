import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { JwksResolver } from "@policing-platform/authz";
import { createApp, createPlatformTokenAuth, logWarn, platformJwksFromEnv, type AuditLogger } from "@puda/api-core";
import type { SourceConfig, SourceConfigs } from "@puda/api-integrations";
import { LiveUpdates } from "./live";
import { RAISE_AUDIENCE, registerRaiseRoutes } from "./routes";
import type { RoadMap } from "./routing/roads";

export { RAISE_AUDIENCE };

const STOP_MS = 3000;

export async function buildRaiseApp(o: { pool: Pool; sources?: SourceConfigs; demo?: SourceConfig; roads?: RoadMap | null; speech?: boolean; jwks?: JwksResolver | null; logger?: boolean; live?: boolean }): Promise<FastifyInstance> {
  const live = o.live ? new LiveUpdates(o.pool) : null;
  await live?.start();
  const ping = () => o.pool.query("SELECT 1");
  const auth = createPlatformTokenAuth({
    audience: RAISE_AUDIENCE,
    jwks: o.jwks !== undefined ? o.jwks : platformJwksFromEnv(),
    queryFn: (text: string, params?: unknown[]) => o.pool.query(text, params as unknown[]),
    publicRoutes: ["/health", "/ready"],
    upsertActor: async () => ({}), // no local user table: the platform token is the identity
  });
  return createApp(
    {
      apiTitle: "RAISE-112 API",
      apiDescription: "Risk assessment and insights beside the 112 emergency line",
      authMiddleware: auth,
      auditLogger: { register: () => undefined } as unknown as AuditLogger, // routes write raise112.audit_event themselves
      dbQueryFn: ping,
      logWarnFn: logWarn,
      readiness: async () => {
        const up = await ping().then(() => true, () => false);
        return { httpStatus: up ? 200 : 503, body: { status: up ? "ok" : "down", checks: { db: up ? "up" : "down" } } };
      },
      compression: false,
      swaggerUi: false,
      domainRoutes: async (app) => {
        app.addHook("preClose", async () => {
          await live?.close();
          setTimeout(() => app.server.closeAllConnections(), STOP_MS).unref(); // a connection that never asked anything would hold up the end for a minute
        });
        registerRaiseRoutes(app, { pool: o.pool, sources: o.sources ?? {}, demo: o.demo, roads: o.roads ?? null, speech: !!o.speech, live });
      },
    },
    o.logger ?? true,
  );
}
