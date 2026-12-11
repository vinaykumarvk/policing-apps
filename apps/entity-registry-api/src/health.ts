// entity-registry readiness: /ready answers 200 once the database is reachable (database down is the only 503); the
// consumer and relay states and the outbox backlog are reported in the body.
import type { Pool } from "pg";

export type CheckState = "up" | "down" | "degraded" | "skipped";

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export interface ReadinessInput {
  pool: Pick<Pool, "query">;
  /** null when no Kafka runner (pubsub push or no transport) */
  consumerRunning: (() => boolean) | null;
  /** null when the relay is disabled */
  relayReady: (() => boolean) | null;
}

export async function readiness(i: ReadinessInput): Promise<{ httpStatus: 200 | 503; body: Record<string, unknown> }> {
  const db = await withTimeout(i.pool.query("SELECT 1").then(() => "up" as const), 2000, "down" as const);
  const checks: Record<string, CheckState> = {
    db,
    observation_consumer: i.consumerRunning === null ? "skipped" : i.consumerRunning() ? "up" : "degraded",
    outbox_relay: i.relayReady === null ? "skipped" : i.relayReady() ? "up" : "degraded",
  };
  if (db === "down") return { httpStatus: 503, body: { status: "down", checks } };
  const backlog = await withTimeout(
    i.pool.query("SELECT count(*)::int AS n FROM entity_registry.event_outbox WHERE published_at IS NULL").then((r) => Number(r.rows[0]?.n ?? 0)),
    2000,
    null as number | null,
  );
  const impaired = Object.entries(checks).some(([k, v]) => k !== "db" && (v === "down" || v === "degraded"));
  return { httpStatus: 200, body: { status: impaired ? "degraded" : "ok", checks, outbox_backlog: backlog } };
}
