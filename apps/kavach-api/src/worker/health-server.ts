// Worker-mode health server (LLD FR-009 §9; API-HEALTH-001/002): only /health and /ready, Fastify without createApp,
// port PORT (default 8087). /ready checks db, kafka, fir_consumer (the cctns.fir.v1 envelope consumer; ADR-006 P4-02:
// the CCTNS connector moved to case-fir); DB down is the only 503.
import Fastify, { type FastifyInstance } from "fastify";
import { overall, type CheckState } from "../health/readiness";

export interface WorkerReadiness {
  db: () => Promise<CheckState>;
  kafka: () => Promise<CheckState>;
  fir_consumer: () => Promise<CheckState> | CheckState;
}

export async function readyBody(checks: WorkerReadiness): Promise<{ http: 200 | 503; body: { status: string; checks: Record<string, CheckState> } }> {
  const [db, kafka, consumer] = await Promise.all([
    checks.db().catch(() => "down" as const),
    checks.kafka().catch(() => "down" as const),
    Promise.resolve()
      .then(() => checks.fir_consumer())
      .catch(() => "down" as const),
  ]);
  const result = { db, kafka, fir_consumer: consumer };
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
