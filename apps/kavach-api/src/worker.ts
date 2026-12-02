// kavach-api worker mode (KAVACH_MODE=worker). P09 skeleton: the process starts behind the same startup guard as api
// mode (index.ts), connects as kavach_worker (KAVACH_WORKER_DATABASE_URL) and serves /health and /ready on PORT
// (default 8087) for the bundle health check. The connector, consumer and schedulers are LLD FR-009 / FR-011 / FR-013
// and are added to startWorker by those phases.
import Fastify from "fastify";
import { assertSecurityConfigAtStartup } from "@puda/api-core";
import type { KavachConfig } from "./config";
import { createKavachPool } from "./db";
import { apiReadiness, sqlCheck } from "./health/api-readiness";

export async function startWorker(config: KavachConfig): Promise<{ close: () => Promise<void> }> {
  const pool = createKavachPool(config.kavachDatabaseUrl);
  await assertSecurityConfigAtStartup({ appId: "kavach", requiresPlatformLoginUrl: false, dbQuery: (sql) => pool.query(sql) });
  const readiness = apiReadiness([sqlCheck("db", () => pool.query("SELECT 1"))]);
  const app = Fastify({ logger: true });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async (_request, reply) => {
    const r = await readiness();
    reply.code(r.httpStatus);
    return r.body;
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
  return {
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}
