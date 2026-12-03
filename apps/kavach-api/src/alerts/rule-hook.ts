// FR-009 consumer hook implementation (LLD FR-011 §9.1, D-10; LLD FR-009 §5.1 AlertRuleHook seam, A-10).
// Runs INSIDE the consumer's store transaction for a newly inserted fir_event row, under SAVEPOINT alert_hook: any error
// rolls back to the savepoint, is logged (error) and counted (kavach_alert_hook_errors_total) — the event is still
// stored (an alert-rule bug never stops ingestion, NFR-2). The 5-minute sweep re-evaluates every enabled rule, so a
// missed raise is recovered without a new event.
import type { PoolClient } from "pg";
import { logError, logInfo } from "@puda/api-core";
import type { AlertRuleHook, FirEventRow } from "../events/alert-hook";
import { candidateRules, raiseForRule } from "./evaluate";

export interface RuleHookDeps {
  candidateRules: typeof candidateRules;
  raiseForRule: typeof raiseForRule;
  logError: (message: string, fields?: Record<string, unknown>) => void;
  logInfo: (message: string, fields?: Record<string, unknown>) => void;
}

const DEFAULT_DEPS: RuleHookDeps = {
  candidateRules,
  raiseForRule,
  logError: (m, f) => logError(m, f),
  logInfo: (m, f) => logInfo(m, f),
};

export function createAlertRuleHook(over: Partial<RuleHookDeps> = {}): AlertRuleHook & { errors(): number } {
  const d = { ...DEFAULT_DEPS, ...over };
  let errors = 0;
  return {
    errors: () => errors,
    async onFirEvent(client: PoolClient, row: FirEventRow): Promise<void> {
      await client.query("SAVEPOINT alert_hook");
      try {
        for (const rule of await d.candidateRules(client, row)) {
          const raised = await d.raiseForRule(client, rule.rule_id);
          if (raised) {
            d.logInfo("ALERT_RAISED", { alertId: raised.alertId, ruleId: rule.rule_id, observed: raised.observed });
            d.logInfo("METRIC", { metric: "kavach_alerts_raised_total", source: "RULE" });
          }
        }
        await client.query("RELEASE SAVEPOINT alert_hook");
      } catch (e) {
        errors++;
        await client.query("ROLLBACK TO SAVEPOINT alert_hook");
        await client.query("RELEASE SAVEPOINT alert_hook");
        d.logError("ALERT_HOOK_FAILED", { fir_id: row.fir_id, error: (e as Error)?.message ?? String(e) });
        d.logInfo("METRIC", { metric: "kavach_alert_hook_errors_total" });
      }
    },
  };
}

/** The hook the worker registers with the FR-009 consumer. */
export const alertRuleHook = createAlertRuleHook();
