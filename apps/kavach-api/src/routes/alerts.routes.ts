// Alert routes (LLD FR-011 §9.4; API-KAV-ALERT-005..007; AUTH-KAV-ALERT-005..007; SR-ALERT-RECIPIENT / AMB-16; SM-ALERT
// T-AL-01 OPEN→ACKNOWLEDGED, T-AL-02 ACKNOWLEDGED→CLOSED, T-AL-03 OPEN→CLOSED; AT-FR011-07/08).
// Recipients for the caller's posting paths P: alert.node_path <@ ANY(P) (a posting covers the alert node) OR
// alert.node_path @> ANY(P) (the caller is posted inside the rule area). Every recipient may acknowledge and close; an alert
// that is not visible to the caller answers 404 (never 403, no existence leak). Forbidden transitions → 409.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { isWithinScope } from "@policing-platform/authz";
import { KavachHttpError, type KavachPrincipal } from "../auth/principal";
import { HEAD_FORMAT } from "../geo/crime-heads";
import { decodeCursor, encodeCursor, isIsoInstant, isUuid } from "../geo/cursor";
import { OFFICER_ROLES, S, badRequest, installErrorHandler, instantParam, intParam, isoOrNull, roleGuard, scoped } from "./fr011-common";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RCP = "(a.node_path <@ ANY ($P::ltree[]) OR a.node_path @> ANY ($P::ltree[]))";

/** P = the caller's posting paths (SR-ALERT-RECIPIENT); a session without posting detail falls back to its scope paths. */
export function recipientPaths(p: KavachPrincipal, scope: string[]): string[] {
  const paths = p.postings.map((x) => x.path).filter((x) => typeof x === "string" && /^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(x));
  return paths.length > 0 ? paths : scope;
}

interface AlertRow {
  alert_id: string;
  source: string;
  rule_id: string | null;
  node_path: string;
  crime_head_cd: string | null;
  observed_count: number | null;
  window_from: Date | null;
  window_to: Date | null;
  status: string;
  acknowledged_by: string | null;
  acknowledged_at: Date | null;
  closed_by: string | null;
  closed_at: Date | null;
  raised_at: Date;
  rule_name?: string | null;
  rule_threshold?: number | null;
  rule_window_minutes?: number | null;
}

const ALERT_COLS = `a.alert_id, a.source, a.rule_id, a.node_path::text AS node_path, a.crime_head_cd, a.observed_count, a.window_from, a.window_to,
                    a.status, a.acknowledged_by, a.acknowledged_at, a.closed_by, a.closed_at, a.raised_at,
                    r.name AS rule_name, r.threshold AS rule_threshold, r.window_minutes AS rule_window_minutes`;

function toAlert(a: AlertRow) {
  return {
    alertId: a.alert_id,
    source: a.source,
    ruleId: a.rule_id,
    ruleName: a.rule_name ?? null,
    nodePath: a.node_path,
    crimeHeadCd: a.crime_head_cd,
    observedCount: a.observed_count,
    windowFrom: isoOrNull(a.window_from),
    windowTo: isoOrNull(a.window_to),
    status: a.status,
    acknowledgedBy: a.acknowledged_by,
    acknowledgedAt: isoOrNull(a.acknowledged_at),
    closedBy: a.closed_by,
    closedAt: isoOrNull(a.closed_at),
    ruleThreshold: a.rule_threshold ?? null,
    ruleWindowMinutes: a.rule_window_minutes ?? null,
    raisedAt: isoOrNull(a.raised_at),
  };
}

/** $P is always the LAST parameter of these statements. */
function withP(sql: string, n: number): string {
  return sql.replace(/\$P/g, `$${n}`);
}

async function loadVisible(pool: Pool, alertId: string, P: string[]): Promise<AlertRow | null> {
  const r = await pool.query(withP(`SELECT ${ALERT_COLS} FROM kavach.alert a LEFT JOIN kavach.alert_rule r ON r.rule_id = a.rule_id WHERE a.alert_id = $1 AND ${RCP}`, 2), [alertId, P]);
  return r.rows[0] ?? null;
}

export async function registerAlertRoutes(app: FastifyInstance, deps: { pool: Pool }): Promise<void> {
  await app.register(async (scope) => {
    installErrorHandler(scope);
    const guard = { preValidation: roleGuard(OFFICER_ROLES) };
    const idParams = { type: "object", required: ["alertId"], properties: { alertId: { type: "string", maxLength: 64 } } } as const;

    // API-KAV-ALERT-005
    scope.get(
      "/api/v1/alerts",
      {
        ...guard,
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: ["OPEN", "ACKNOWLEDGED", "CLOSED"] },
              source: { type: "string", enum: ["RULE", "ANOMALY"] },
              crimeHead: S.head,
              from: S.dateTime,
              to: S.dateTime,
              nodePath: S.nodePath,
              limit: S.int,
              cursor: S.cursor,
            },
          },
        },
      },
      async (req: FastifyRequest) => {
        const { principal, scope: sc } = scoped(req);
        const P = recipientPaths(principal, sc);
        const q = req.query as { status?: string; source?: string; crimeHead?: string; from?: string; to?: string; nodePath?: string; limit?: string; cursor?: string };
        if (q.nodePath !== undefined && !isWithinScope(q.nodePath, P)) throw new KavachHttpError(403, "OUT_OF_SCOPE", "Requested area is outside your jurisdiction");
        if (q.crimeHead !== undefined && !HEAD_FORMAT.test(q.crimeHead)) throw badRequest("crimeHead is not a crime-head code");
        const limit = intParam(q.limit, "limit", 50, 1, 200);
        const from = instantParam(q.from, "from");
        const to = instantParam(q.to, "to");
        const cur = q.cursor ? decodeCursor(q.cursor, { t: isIsoInstant, i: isUuid }) : null;
        const r = await deps.pool.query(
          withP(
            `SELECT ${ALERT_COLS} FROM kavach.alert a LEFT JOIN kavach.alert_rule r ON r.rule_id = a.rule_id
              WHERE ${RCP} AND ($1::text IS NULL OR a.status = $1) AND ($2::text IS NULL OR a.source = $2)
                AND ($3::text IS NULL OR a.crime_head_cd = $3 OR split_part(a.crime_head_cd, '_', 1) = $3)
                AND ($4::timestamptz IS NULL OR a.raised_at >= $4) AND ($5::timestamptz IS NULL OR a.raised_at < $5)
                AND ($6::ltree IS NULL OR a.node_path <@ $6::ltree)
                AND ($7::timestamptz IS NULL OR (a.raised_at, a.alert_id) < ($7, $8::uuid))
              ORDER BY a.raised_at DESC, a.alert_id DESC LIMIT $9`,
            10,
          ),
          [q.status ?? null, q.source ?? null, q.crimeHead ?? null, from, to, q.nodePath ?? null, cur?.t ?? null, cur?.i ?? null, limit + 1, P],
        );
        const rows = r.rows as AlertRow[];
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        return {
          items: page.map(toAlert),
          nextCursor: rows.length > limit && last ? encodeCursor({ t: last.raised_at.toISOString(), i: last.alert_id }) : null,
        };
      },
    );

    // API-KAV-ALERT-006 — T-AL-01 (audited alert.acknowledge)
    scope.post("/api/v1/alerts/:alertId/acknowledge", { ...guard, config: { auditAction: "alert.acknowledge" }, schema: { params: idParams } }, async (req: FastifyRequest) => {
      const id = (req.params as { alertId: string }).alertId;
      req.auditDetail = { alertId: id, fromStatus: "OPEN", toStatus: "ACKNOWLEDGED" };
      const { principal, scope: sc } = scoped(req);
      if (!UUID_RE.test(id)) throw new KavachHttpError(404, "NOT_FOUND", "Alert not found");
      const P = recipientPaths(principal, sc);
      const r = await deps.pool.query(
        withP(`UPDATE kavach.alert a SET status = 'ACKNOWLEDGED', acknowledged_by = $2, acknowledged_at = now()
                WHERE a.alert_id = $1 AND a.status = 'OPEN' AND ${RCP} RETURNING a.alert_id`, 3),
        [id.toLowerCase(), principal.username, P],
      );
      const row = await loadVisible(deps.pool, id.toLowerCase(), P);
      if (!row) throw new KavachHttpError(404, "NOT_FOUND", "Alert not found");
      if (!r.rowCount) {
        req.auditDetail = { alertId: id, fromStatus: row.status, toStatus: "ACKNOWLEDGED" };
        throw new KavachHttpError(409, "ALERT_STATUS_INVALID", `The alert is already ${row.status.toLowerCase()}`);
      }
      return toAlert(row);
    });

    // API-KAV-ALERT-007 — T-AL-02 / T-AL-03 (audited alert.close)
    scope.post("/api/v1/alerts/:alertId/close", { ...guard, config: { auditAction: "alert.close" }, schema: { params: idParams } }, async (req: FastifyRequest) => {
      const id = (req.params as { alertId: string }).alertId;
      req.auditDetail = { alertId: id, toStatus: "CLOSED" };
      const { principal, scope: sc } = scoped(req);
      if (!UUID_RE.test(id)) throw new KavachHttpError(404, "NOT_FOUND", "Alert not found");
      const P = recipientPaths(principal, sc);
      const c = await deps.pool.connect();
      let from: string;
      try {
        await c.query("BEGIN");
        const s = await c.query(withP(`SELECT a.status FROM kavach.alert a WHERE a.alert_id = $1 AND ${RCP} FOR UPDATE`, 2), [id.toLowerCase(), P]);
        if (!s.rows[0]) throw new KavachHttpError(404, "NOT_FOUND", "Alert not found");
        from = s.rows[0].status;
        if (from === "CLOSED") throw new KavachHttpError(409, "ALERT_STATUS_INVALID", "The alert is already closed");
        await c.query("UPDATE kavach.alert SET status = 'CLOSED', closed_by = $2, closed_at = now() WHERE alert_id = $1 AND status IN ('OPEN','ACKNOWLEDGED')", [
          id.toLowerCase(),
          principal.username,
        ]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
      req.auditDetail = { alertId: id, fromStatus: from, toStatus: "CLOSED" };
      return toAlert((await loadVisible(deps.pool, id.toLowerCase(), P)) as AlertRow);
    });
  });
}
