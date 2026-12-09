import { getForensicEngine } from "./engine-factory";
import { transitionCanReach } from "./transitions";
import type { TransactionHandle } from "@puda/workflow-engine";
import pg from "pg";

export type TransitionResult = { success: boolean; newStateId?: string; error?: string; details?: Record<string, unknown> };

/**
 * FR-015 WP-5 (PC-001): the single enforcement point for report publishing. Every caller of executeTransition — the
 * report transition route, the generic task-action route, anything added later — reaches PUBLISHED only through this
 * handler (registered by routes/report.routes.ts: step-up check + consumption in one transaction). With no handler
 * registered the transition fails closed with STEP_UP_REQUIRED.
 */
type ReportPublishHandler = (
  reportId: string, transitionId: string, actorUserId: string, actorRoles: string[], remarks?: string,
) => Promise<TransitionResult>;
let reportPublishHandler: ReportPublishHandler | null = null;

export function setReportPublishHandler(handler: ReportPublishHandler): void {
  reportPublishHandler = handler;
}

export async function executeTransition(
  entityId: string, entityType: string, transitionId: string,
  actorUserId: string, actorType: string, actorRoles: string[],
  remarks?: string, payload?: Record<string, unknown>, existingClient?: pg.PoolClient
): Promise<TransitionResult> {
  // Outside the publish handler's own transaction (which passes its client), a transition that can reach
  // PUBLISHED is always routed through the step-up handler.
  if (!existingClient && entityType === "forensic_report" && transitionCanReach(entityType, transitionId, "PUBLISHED")) {
    if (!reportPublishHandler) return { success: false, error: "STEP_UP_REQUIRED", details: { action: "report_publish" } };
    return reportPublishHandler(entityId, transitionId, actorUserId, actorRoles, remarks);
  }
  const engine = getForensicEngine();
  const existingTxn: TransactionHandle | undefined = existingClient ? { client: existingClient } : undefined;
  const result = await engine.executeTransition(
    { entityRef: { entityId, entityType }, transitionId, actor: { actorId: actorUserId, actorType, roles: actorRoles }, remarks, payload },
    existingTxn
  );
  return { success: result.success, newStateId: result.newStateId, error: result.errorCode ?? result.error };
}
