// api-mode /ready composition (LLD FR-004 §4.6; API-HEALTH-002 ReadyResponse). Checks run in parallel, each bounded by
// 2 s. status = "down" (HTTP 503) when any CRITICAL check is not up; "degraded" (200) when a non-critical check is down
// or degraded; else "ok" (200). P09 wires the skeleton checks (db, cctns_query_db); later phases add theirs through
// `extra` (dictionary — FR-004, object_store — FR-005, kafka/cctns_connector — FR-009, tiles/analytics — FR-010/011,
// llm_gateway — FR-004) without changing this module.
export type CheckState = "up" | "down" | "degraded";

export interface ReadinessCheck {
  name: string;
  critical: boolean;
  run: () => Promise<CheckState>;
}

export const CHECK_TIMEOUT_MS = 2000;

async function bounded(check: ReadinessCheck, timeoutMs: number): Promise<CheckState> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      check.run().catch(() => "down" as const),
      new Promise<CheckState>((resolve) => {
        timer = setTimeout(() => resolve("down"), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `SELECT 1` on a pool → up, anything else → down. */
export function sqlCheck(name: string, query: () => Promise<unknown>, critical = true): ReadinessCheck {
  return {
    name,
    critical,
    run: async () => {
      await query();
      return "up";
    },
  };
}

export function apiReadiness(
  checks: ReadinessCheck[],
  extraBody?: () => Record<string, unknown>,
  timeoutMs = CHECK_TIMEOUT_MS,
): () => Promise<{ httpStatus: 200 | 503; body: Record<string, unknown> }> {
  return async () => {
    const states = await Promise.all(checks.map((c) => bounded(c, timeoutMs)));
    const result: Record<string, CheckState> = {};
    checks.forEach((c, i) => {
      result[c.name] = states[i];
    });
    const criticalDown = checks.some((c, i) => c.critical && states[i] !== "up");
    const nonCriticalImpaired = checks.some((c, i) => !c.critical && states[i] !== "up");
    const status = criticalDown ? "down" : nonCriticalImpaired ? "degraded" : "ok";
    return {
      httpStatus: criticalDown ? 503 : 200,
      body: { status, checks: result, ...(extraBody ? extraBody() : {}) },
    };
  };
}
