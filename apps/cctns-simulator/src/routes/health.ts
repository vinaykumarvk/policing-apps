/**
 * GET /health, GET /ready — getHealth / getReady (LLD FR-003 §4.7). No auth, no fault injection.
 */
import type { FastifyInstance } from "fastify";
import type pg from "pg";

export async function healthRoutes(app: FastifyInstance, deps: { pool: pg.Pool }): Promise<void> {
  app.get("/health", async () => ({ status: "ok" }));
  // Liveness alias under the API base path: the phase check polls CCTNS_SIM_BASE_URL + /health before running the
  // contract suite. Same body, no auth, exempt from fault injection (faults.ts).
  app.get("/cctns/v1/health", async () => ({ status: "ok" }));
  app.get("/ready", async (_req, reply) => {
    const ok = await Promise.race([
      deps.pool.query("SELECT 1").then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((r) => setTimeout(() => r(false), 2000).unref()),
    ]);
    if (ok) return { status: "ok", checks: { db: "up" } };
    return reply.code(503).send({ status: "down", checks: { db: "down" } });
  });
}
