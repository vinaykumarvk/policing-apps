/**
 * D-5 system AUTO_ESCALATE (FR-012-legacy §5 "D-5 / S-6"; API-LEG-005): the SLA scheduler cannot sign, so an
 * automatic escalation of an alert is RAISE-ONLY — it records an escalation request (pending_approval = TRUE), raises an
 * ESCALATION output (requested_by system:dopams:sla-scheduler, node = parent unit) and links it, all in one
 * transaction. The alert state does not change; the escalation happens only after an officer signs it through
 * POST /api/v1/alerts/:id/escalation/approve (D-2) or the sign-off queue.
 */
import { parentNodePathForUnit, raiseAndLink } from "@puda/ai-signoff";
import { getClient } from "../db";
import { auditRaise } from "../ai-signoff-audit";

export const SLA_REQUESTER = "system:dopams:sla-scheduler";

export async function raiseAutoEscalation(
  alertId: string,
  reason = "SLA breached – auto-escalation requested",
): Promise<{ success: boolean; newStateId?: string; error?: string; outputId?: string }> {
  const client = await getClient();
  let outputId: string;
  let stateId: string;
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `SELECT state_id, unit_id, pending_approval, escalation_level FROM alert WHERE alert_id = $1::uuid FOR UPDATE`,
      [alertId],
    );
    const a = r.rows[0];
    if (!a) {
      await client.query("ROLLBACK");
      return { success: false, error: "ENTITY_NOT_FOUND" };
    }
    stateId = a.state_id;
    if (a.pending_approval === true || (typeof a.state_id === "string" && a.state_id.startsWith("ESCALATED"))) {
      await client.query("ROLLBACK");
      return { success: false, error: "ALREADY_PENDING" };
    }
    await client.query(
      `UPDATE alert SET pending_approval = TRUE, escalation_reason = $2, approval_requested_at = NOW(), updated_at = NOW()
        WHERE alert_id = $1::uuid`,
      [alertId, reason],
    );
    outputId = await raiseAndLink(client, {
      app: "dopams",
      outputType: "ESCALATION",
      table: "alert",
      pkColumn: "alert_id",
      pk: alertId,
      nodePath: await parentNodePathForUnit(client, a.unit_id ?? null),
      payload: { alertId, reason, fromUnitId: a.unit_id ?? null, toUnitId: a.unit_id ?? null, level: Number(a.escalation_level ?? 0) + 1 },
      modelRef: "legacy:dopams:sla-scheduler",
      requestedBy: SLA_REQUESTER,
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    return { success: false, error: (err as Error).message };
  } finally {
    client.release();
  }
  await auditRaise({ outputId, outputType: "ESCALATION", subjectRef: `alert:${alertId}`, requestedBy: SLA_REQUESTER, requestId: "sla-scheduler" });
  return { success: true, newStateId: stateId, outputId };
}
