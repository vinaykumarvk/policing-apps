import { pool, query } from "../db";
import { logInfo, logWarn } from "@puda/api-core";
import { raiseAlertEscalation } from "../ai-signoff-registry";

/**
 * Escalation sources (FR-012-legacy §5 S-1/S-2/S-5, §11 decision 4, CAV-C03a; sm_alert.escalation_source, one-way while
 * an escalation is open — gate_alert_escalation_fn):
 *   'SLA'     — S-2 time-based escalation from the SLA scheduler: not an AI output, no raise, not gated.
 *   'OFFICER' — S-1/S-5 officer-initiated requests (approval_requested_by recorded): not gated.
 *   'AI'      — AI-sourced requests (classifier / rule recommendation, AUTO_ESCALATE): raise + link an ESCALATION
 *               output; the approval goes through signOffAndApply (escalation.routes.ts / alert.routes.ts).
 */
export type EscalationSource = "AI" | "SLA" | "OFFICER";

/** Parent unit of a unit (organization_unit.parent_unit_id), or null. */
async function parentUnitOf(unitId: string | null): Promise<string | null> {
  if (!unitId) return null;
  const r = await query(`SELECT parent_unit_id FROM organization_unit WHERE unit_id = $1`, [unitId]);
  return (r.rows[0]?.parent_unit_id as string | null | undefined) ?? null;
}

/** S-2: check alerts against SLA rules and request escalation of breached ones (escalation_source = 'SLA'). */
export async function checkAndEscalate(): Promise<number> {
  let breached;
  try {
    // Find alerts that breached SLA and haven't been escalated yet
    breached = await query(
      `SELECT a.alert_id, a.priority, a.unit_id, a.escalation_level,
              sr.sla_minutes, sr.escalate_to_parent
       FROM sm_alert a
       JOIN sla_rule sr ON sr.priority = a.priority AND sr.entity_type = 'sm_alert' AND sr.is_active = TRUE
       WHERE a.state_id NOT IN ('RESOLVED', 'CLOSED')
         AND a.is_ai_draft IS NOT TRUE   -- AM-PPB005: an AI draft is not escalated before its classification sign-off
         AND a.created_at + (sr.sla_minutes || ' minutes')::interval < NOW()
         AND a.pending_approval = FALSE
         AND sr.escalate_to_parent = TRUE
         AND a.escalation_level < 3`,
    );
  } catch (err) {
    logWarn("Auto-escalation check failed", { error: String(err) });
    return 0;
  }

  let escalated = 0;
  for (const alert of breached.rows) {
    if (!alert.unit_id) continue;
    try {
      const parent = await parentUnitOf(alert.unit_id);
      if (!parent) continue;
      // An open AI escalation cannot be relabelled SLA (AI_GATE_ORIGIN_ONE_WAY): that alert is skipped, the rest go on.
      await query(
        `UPDATE sm_alert SET
           pending_approval = TRUE,
           escalation_source = 'SLA',
           escalation_reason = 'SLA breach: ' || $2 || ' priority exceeded ' || $3 || ' minutes',
           escalation_level = escalation_level + 1,
           updated_at = NOW()
         WHERE alert_id = $1`,
        [alert.alert_id, alert.priority, alert.sla_minutes],
      );
      escalated++;
    } catch (err) {
      logWarn("Auto-escalation skipped an alert", { alertId: alert.alert_id, error: String((err as Error).message ?? err).split(":")[0] });
    }
  }

  if (escalated > 0) {
    logInfo("AUTO_ESCALATION_COMPLETE", { escalated });
  }
  return escalated;
}

/** S-1: an officer requests escalation (escalation_source = 'OFFICER', requester recorded; not gated). */
export async function requestEscalationApproval(
  alertId: string, userId: string, reason: string,
): Promise<boolean> {
  const result = await query(
    `UPDATE sm_alert SET
       pending_approval = TRUE,
       escalation_source = 'OFFICER',
       approval_requested_by = $2,
       approval_requested_at = NOW(),
       escalation_reason = $3,
       updated_at = NOW()
     WHERE alert_id = $1 AND pending_approval = FALSE
     RETURNING alert_id`,
    [alertId, userId, reason],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * AI-sourced escalation request (pattern A, §4.1): pending + escalation_source 'AI' + an ESCALATION output raised by
 * `system:social-media:<service>` (node = parent unit path), linked while the alert is not escalated — one transaction.
 * Returns the output id, or null when the alert already has a pending request.
 */
export async function requestAiEscalation(alertId: string, reason: string, service: string): Promise<string | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `UPDATE sm_alert SET pending_approval = TRUE, escalation_source = 'AI', approval_requested_by = NULL,
              approval_requested_at = NOW(), escalation_reason = $2, updated_at = NOW()
        WHERE alert_id = $1 AND pending_approval = FALSE AND is_ai_draft IS NOT TRUE RETURNING alert_id`, // AM-PPB005
      [alertId, reason],
    );
    if (!r.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const outputId = await raiseAlertEscalation(client, alertId, `system:social-media:${service}`, reason);
    await client.query("COMMIT");
    return outputId;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The source of the alert's current escalation (null = legacy / AI) and whether a request is pending. */
export async function escalationStateOf(alertId: string): Promise<{ source: string | null; pending: boolean; stateId: string } | null> {
  const r = await query(`SELECT escalation_source, pending_approval, state_id FROM sm_alert WHERE alert_id = $1`, [alertId]);
  const row = r.rows[0];
  return row ? { source: row.escalation_source ?? null, pending: row.pending_approval === true, stateId: row.state_id } : null;
}

/** S-3 for SLA / OFFICER-sourced escalations (not gated): moves the alert to the parent unit; basis recorded. */
export async function approveEscalation(
  alertId: string, approverUserId: string, basis: string,
): Promise<boolean> {
  const result = await query(
    `UPDATE sm_alert a SET
       pending_approval = FALSE,
       approved_by = $2,
       approved_at = NOW(),
       escalated_from_unit_id = a.unit_id,
       unit_id = COALESCE((SELECT parent_unit_id FROM organization_unit WHERE unit_id = a.unit_id), a.unit_id),
       escalation_level = a.escalation_level + 1,
       state_id = 'ESCALATED',
       escalation_reason = COALESCE(a.escalation_reason, '') || ' [APPROVED: ' || $3 || ']',
       updated_at = NOW()
     WHERE a.alert_id = $1 AND a.pending_approval = TRUE
     RETURNING alert_id`,
    [alertId, approverUserId, basis],
  );
  return (result.rowCount ?? 0) > 0;
}

/** S-4 for SLA / OFFICER-sourced escalations (not gated): basis recorded. */
export async function rejectEscalation(
  alertId: string, rejectorUserId: string, basis: string,
): Promise<boolean> {
  const result = await query(
    `UPDATE sm_alert SET
       pending_approval = FALSE,
       approved_by = $2,
       approved_at = NOW(),
       escalation_reason = COALESCE(escalation_reason, '') || ' [REJECTED: ' || $3 || ']',
       updated_at = NOW()
     WHERE alert_id = $1 AND pending_approval = TRUE
     RETURNING alert_id`,
    [alertId, rejectorUserId, basis],
  );
  return (result.rowCount ?? 0) > 0;
}
