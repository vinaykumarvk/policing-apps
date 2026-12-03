// Worker-mode health server (LLD FR-009 §9; API-HEALTH-001/002): only /health and /ready, Fastify without createApp,
// port PORT (default 8087). /ready checks db, kafka, cctns_connector; DB down is the only 503.
import Fastify, { type FastifyInstance } from "fastify";
import { overall, type CheckState } from "../health/readiness";

export interface WorkerReadiness {
  db: () => Promise<CheckState>;
  kafka: () => Promise<CheckState>;
  cctns_connector: () => Promise<CheckState> | CheckState;
}

export async function readyBody(checks: WorkerReadiness): Promise<{ http: 200 | 503; body: { status: string; checks: Record<string, CheckState> } }> {
  const [db, kafka, conn] = await Promise.all([
    checks.db().catch(() => "down" as const),
    checks.kafka().catch(() => "down" as const),
    Promise.resolve()
      .then(() => checks.cctns_connector())
      .catch(() => "down" as const),
  ]);
  const result = { db, kafka, cctns_connector: conn };
  const o = overall(result);
  return { http: o.http, body: { status: o.status, checks: result } };
}

export async function startHealthServer(
  port: number,
  checks: WorkerReadiness,
  opts: { host?: string; logger?: boolean } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async (_req, reply) => {
    const r = await readyBody(checks);
    reply.code(r.http);
    return r.body;
  });
  await app.listen({ host: opts.host ?? "0.0.0.0", port });
  return app;
}
