/**
 * GET /cctns/v1/changes — cctnsListChanges (LLD FR-003 §4.6, D-5, D-6; DATA_MODEL §8 F-010).
 * Only rows whose writing transaction is older than pg_snapshot_xmin are returned (safe watermark); outbox writers
 * are serialised by pg_advisory_xact_lock(7300201) in record_fir_change(), so change_seq order = commit order.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type pg from "pg";
import { cctnsError } from "../errors";

export async function changeRoutes(app: FastifyInstance, deps: { pool: pg.Pool; guard: preHandlerHookHandler }): Promise<void> {
  app.get("/cctns/v1/changes", { preHandler: deps.guard }, async (req, reply) => {
    const q = req.query as Record<string, string | string[] | undefined>;
    for (const k of Object.keys(q)) {
      if (k !== "after" && k !== "limit") return cctnsError(reply, 400, "VALIDATION_ERROR", `unknown query parameter ${k}`, { details: { field: k, rule: "additionalProperties" } });
    }
    const after = q.after;
    if (typeof after !== "string" || !/^[0-9]{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) {
      return cctnsError(reply, 400, "CCTNS_CURSOR_INVALID", "after must be a change_seq returned by this feed (0 = from start)");
    }
    const lim = q.limit;
    if (lim !== undefined && (typeof lim !== "string" || !/^[0-9]{1,4}$/.test(lim) || Number(lim) < 1 || Number(lim) > 1000)) {
      return cctnsError(reply, 400, "VALIDATION_ERROR", "limit must be an integer 1..1000", { details: { field: "limit", rule: "1..1000" } });
    }
    const limit = lim === undefined ? 500 : Number(lim);
    const c = await deps.pool.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const h = await c.query("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin, COALESCE(max(change_seq), 0)::text AS max_seq FROM cctns_outbox.fir_change");
      const xmin = h.rows[0].xmin as string;
      if (BigInt(after) > BigInt(h.rows[0].max_seq)) {
        await c.query("COMMIT");
        return cctnsError(reply, 400, "CCTNS_CURSOR_INVALID", "after is beyond the end of the feed");
      }
      const w = await c.query("SELECT COALESCE(max(change_seq), 0)::text AS watermark FROM cctns_outbox.fir_change WHERE txid < $1::xid8", [xmin]);
      const r = await c.query(
        `SELECT o.change_seq, o.fir_id, o.record_version, o.change_type,
                to_char(o.changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS changed_at, f.ps_cd, f.fir_reg_num
           FROM cctns_outbox.fir_change o
           JOIN cctns.t_fir_registration f ON f.fir_id = o.fir_id
          WHERE o.change_seq > $1 AND o.txid < $2::xid8
          ORDER BY o.change_seq
          LIMIT $3 + 1`,
        [after, xmin, limit],
      );
      await c.query("COMMIT");
      const more = r.rows.length > limit;
      const items = (more ? r.rows.slice(0, limit) : r.rows).map((x) => ({
        change_seq: Number(x.change_seq),
        fir_id: Number(x.fir_id),
        ps_cd: x.ps_cd,
        fir_reg_num: x.fir_reg_num,
        record_version: Number(x.record_version),
        change_type: x.change_type,
        changed_at: x.changed_at,
      }));
      return { items, next_after: items.length ? items[items.length - 1].change_seq : Number(after), has_more: more, watermark: Number(w.rows[0].watermark) };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  });
}
