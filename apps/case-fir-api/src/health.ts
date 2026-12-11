// case-fir readiness (D-P4-2: /ready answers 200 once the database is reachable; database down is the only 503). The
// connector check is the in-process poller status (moved from kavach-api health/readiness.ts with the poller, LLD
// FR-009 §9); outbox backlog is reported for the relay (R-P4-2).
import type { Pool } from "pg";
import type { PollerStatus } from "@puda/api-integrations";
import { CASE_FIR_SCHEMA } from "./fir-events";

export type CheckState = "up" | "down" | "degraded" | "skipped";

const STALE_MS = 60_000;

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

/** SELECT 1, 2 s timeout → up | down */
export async function checkDb(pool: Pick<Pool, "query">): Promise<CheckState> {
  return withTimeout(pool.query("SELECT 1").then(() => "up" as const), 2000, "down" as const);
}

/** In-process poller: STANDBY on the lock is another replica polling (skipped); a mode mismatch is down. */
export function checkConnectorInProcess(s: PollerStatus, now: Date = new Date()): CheckState {
  if (s.state === "STANDBY") return s.standbyReason === "mode" ? "down" : "skipped";
  if (s.state === "DEGRADED") return "degraded";
  if (s.lagSeconds !== null && s.lagSeconds > 60) return "degraded";
  if (s.lastSuccessAt === null) return "degraded";
  if (now.getTime() - Date.parse(s.lastSuccessAt) > STALE_MS) return "degraded";
  return "up";
}

/** Unpublished outbox rows (null when the database cannot answer). */
export async function outboxBacklog(pool: Pick<Pool, "query">): Promise<number | null> {
  return withTimeout(
    pool.query(`SELECT count(*)::int AS n FROM ${CASE_FIR_SCHEMA}.event_outbox WHERE published_at IS NULL`).then((r) => Number(r.rows[0]?.n ?? 0)),
    2000,
    null,
  );
}

export interface ReadinessInput {
  pool: Pick<Pool, "query">;
  poller: { status(): PollerStatus };
  /** null when the relay is disabled */
  relayReady: (() => boolean) | null;
}

export async function readiness(i: ReadinessInput): Promise<{ httpStatus: 200 | 503; body: Record<string, unknown> }> {
  const db = await checkDb(i.pool);
  const checks: Record<string, CheckState> = {
    db,
    cctns_connector: checkConnectorInProcess(i.poller.status()),
    outbox_relay: i.relayReady === null ? "skipped" : i.relayReady() ? "up" : "degraded",
  };
  const backlog = db === "up" ? await outboxBacklog(i.pool) : null;
  if (db === "down") return { httpStatus: 503, body: { status: "down", checks } };
  const impaired = Object.entries(checks).some(([k, v]) => k !== "db" && (v === "down" || v === "degraded"));
  return { httpStatus: 200, body: { status: impaired ? "degraded" : "ok", checks, outbox_backlog: backlog } };
}
