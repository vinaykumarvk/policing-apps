// Worker jobs `alert-rule-sweep` and `kpi-views-refresh` (LLD FR-011 §9.1, §9.6, D-2; AT-FR011-06).
// The sweep re-evaluates every enabled rule every 5 minutes, each in its own transaction, so enabling a rule raises within
// ≤ 5 min with no new event and a hook failure (D-10) is recovered. The KPI refresh calls the SECURITY DEFINER
// analytics.refresh_kpi_views() (the worker login does not own the MVs, CAV-B05).
import type { Pool } from "pg";
import type { WorkerContext, WorkerJob } from "../worker/job-registry";
import { raiseForRule } from "./evaluate";

export async function sweepRules(pool: Pool, log?: WorkerContext["log"]): Promise<string[]> {
  const rules = await pool.query("SELECT rule_id FROM kavach.alert_rule WHERE enabled ORDER BY rule_id");
  const raised: string[] = [];
  for (const { rule_id } of rules.rows as Array<{ rule_id: string }>) {
    try {
      const r = await raiseForRule(pool, rule_id);
      if (r) {
        raised.push(r.alertId);
        log?.info("ALERT_RAISED", { alertId: r.alertId, ruleId: rule_id, observed: r.observed });
        log?.info("METRIC", { metric: "kavach_alerts_raised_total", source: "RULE" });
      }
    } catch (e) {
      log?.error("alert-rule-sweep rule failed", { ruleId: rule_id, error: (e as Error).message });
    }
  }
  return raised;
}

export const alertRuleSweepJob: WorkerJob = {
  name: "alert-rule-sweep",
  intervalMs: 300_000,
  runOnStart: true,
  async run(ctx) {
    await sweepRules(ctx.pool, ctx.log);
  },
};

export async function refreshKpiViews(pool: Pool): Promise<Date> {
  const r = await pool.query("SELECT analytics.refresh_kpi_views() AS t");
  return r.rows[0].t;
}

export const kpiViewsRefreshJob: WorkerJob = {
  name: "kpi-views-refresh",
  intervalMs: 300_000,
  runOnStart: true,
  async run(ctx) {
    const t0 = Date.now();
    await refreshKpiViews(ctx.pool);
    ctx.log.info("METRIC", { metric: "kavach_kpi_refresh_ms", duration_ms: Date.now() - t0 });
  },
};
