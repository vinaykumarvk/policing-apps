/**
 * GET /cctns/v1/firs (cctnsSearchFirs) and GET /cctns/v1/firs/{firId} (cctnsGetFir) — LLD FR-003 §4.3, §4.4.
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type pg from "pg";
import { cctnsError } from "../errors";
import { PERSON_IDENTIFIERS_SCOPE } from "../oauth/client-store";
import { PageTokenError, decodeToken, encodeToken } from "../paging";

export const DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?$/;

/** reg_from/reg_to: with a zone/offset converted to IST; without, read as IST (D-7). Returns naive IST text or null. */
export function toIst(v: string): string | null {
  if (!DT_RE.test(v)) return null;
  const hasZone = /(Z|[+-]\d{2}:\d{2})$/.test(v);
  if (!hasZone) {
    const d = new Date(v.slice(0, 19) + "Z");
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19) !== v.slice(0, 19) ? null : v.slice(0, 19).replace("T", " ");
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  return new Date(t + 5.5 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

export const firSearchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ps_cd: { type: "string", maxLength: 12 },
    dist_cd: { type: "string", maxLength: 8 },
    crime_head_cd: { type: "string", maxLength: 8 },
    fir_status_cd: { type: "string", enum: ["UI", "CS", "FR", "CL"] },
    reg_from: { type: "string", maxLength: 40, pattern: DT_RE.source },
    reg_to: { type: "string", maxLength: 40, pattern: DT_RE.source },
    fir_reg_num: { type: "string", maxLength: 32 },
    page_size: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    page_token: { type: "string", maxLength: 200 },
  },
} as const;

const isPosInt = (k: unknown): k is number => typeof k === "number" && Number.isSafeInteger(k) && k >= 0;
const ts = (c: string) => `to_char(${c}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function firRoutes(app: FastifyInstance, deps: { pool: pg.Pool; guard: preHandlerHookHandler }): Promise<void> {
  app.get("/cctns/v1/firs", { preHandler: deps.guard, schema: { querystring: firSearchSchema } }, async (req, reply) => {
    const q = req.query as Record<string, string | number | undefined>;
    const regFrom = q.reg_from !== undefined ? toIst(String(q.reg_from)) : null;
    const regTo = q.reg_to !== undefined ? toIst(String(q.reg_to)) : null;
    if ((q.reg_from !== undefined && !regFrom) || (q.reg_to !== undefined && !regTo)) {
      return cctnsError(reply, 400, "VALIDATION_ERROR", "reg_from/reg_to must be date-times", { details: { field: q.reg_from !== undefined && !regFrom ? "reg_from" : "reg_to", rule: "format" } });
    }
    if (regFrom && regTo && regFrom > regTo) return cctnsError(reply, 400, "VALIDATION_ERROR", "reg_from must not be after reg_to", { details: { field: "reg_from", rule: "<= reg_to" } });
    const filters = { ps_cd: q.ps_cd, dist_cd: q.dist_cd, crime_head_cd: q.crime_head_cd, fir_status_cd: q.fir_status_cd, reg_from: regFrom, reg_to: regTo, fir_reg_num: q.fir_reg_num };
    let after = 0;
    if (q.page_token !== undefined) {
      try {
        after = decodeToken(String(q.page_token), filters, isPosInt);
      } catch (e) {
        if (e instanceof PageTokenError) return cctnsError(reply, 400, "VALIDATION_ERROR", e.message, { details: { field: "page_token", rule: "filters" } });
        throw e;
      }
    }
    const pageSize = Number(q.page_size ?? 50);
    const r = await deps.pool.query(
      `SELECT f.fir_id, f.fir_reg_num, f.ps_cd, ps.dist_cd, ${ts("f.fir_reg_dt")} AS fir_reg_dt, cd.crime_head_cd, f.fir_status_cd,
              f.record_version, ${ts("f.updated_dt")} AS updated_dt
         FROM cctns.t_fir_registration f
         JOIN cctns.m_police_station ps ON ps.ps_cd = f.ps_cd
         LEFT JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id
        WHERE f.fir_id > $1
          AND ($2::varchar IS NULL OR f.ps_cd = $2)
          AND ($3::varchar IS NULL OR ps.dist_cd = $3)
          AND ($4::varchar IS NULL OR cd.crime_head_cd = $4 OR split_part(cd.crime_head_cd, '_', 1) = $4)
          AND ($5::varchar IS NULL OR f.fir_status_cd = $5)
          AND ($6::timestamp IS NULL OR f.fir_reg_dt >= $6)
          AND ($7::timestamp IS NULL OR f.fir_reg_dt <= $7)
          AND ($8::varchar IS NULL OR f.fir_reg_num = $8)
        ORDER BY f.fir_id
        LIMIT $9 + 1`,
      [after, q.ps_cd ?? null, q.dist_cd ?? null, q.crime_head_cd ?? null, q.fir_status_cd ?? null, regFrom, regTo, q.fir_reg_num ?? null, pageSize],
    );
    const more = r.rows.length > pageSize;
    const rows = more ? r.rows.slice(0, pageSize) : r.rows;
    const items = rows.map((x) => ({ ...x, fir_id: Number(x.fir_id), record_version: Number(x.record_version) }));
    return { page_size: pageSize, next_page_token: more ? encodeToken(items[items.length - 1].fir_id, filters) : null, items };
  });

  app.get("/cctns/v1/firs/:firId", { preHandler: deps.guard }, async (req, reply) => {
    const raw = (req.params as { firId: string }).firId;
    if (!/^[0-9]{1,19}$/.test(raw) || BigInt(raw) < 1n || BigInt(raw) > 9223372036854775807n) {
      return cctnsError(reply, 400, "VALIDATION_ERROR", "firId must be an integer >= 1", { details: { field: "firId", rule: "integer >= 1" } });
    }
    // D-P5-2: unmasked mobile_no / uid_no per person only for a token holding cctns.person.identifiers.read
    const identifiers = (req.tokenScopes ?? []).includes(PERSON_IDENTIFIERS_SCOPE);
    const c = await deps.pool.connect();
    let body: Record<string, unknown> | null = null;
    try {
      await c.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
      const f = await c.query(
        `SELECT f.fir_id, f.fir_reg_num, f.ps_cd, ${ts("f.fir_reg_dt")} AS fir_reg_dt, ${ts("f.info_receipt_dt")} AS info_receipt_dt,
                ${ts("f.occ_from_dt")} AS occ_from_dt, ${ts("f.occ_to_dt")} AS occ_to_dt, f.occ_place_text, f.occ_lat, f.occ_long,
                f.occ_geo_prec_cd, f.brief_facts, f.fir_status_cd, f.record_version, ${ts("f.updated_dt")} AS updated_dt,
                ps.dist_cd, ps.ps_name_en, ps.ps_name_te, ps.ps_lat, ps.ps_long
           FROM cctns.t_fir_registration f JOIN cctns.m_police_station ps USING (ps_cd) WHERE f.fir_id = $1`,
        [raw],
      );
      if (f.rowCount) {
        const x = f.rows[0];
        const cd = await c.query("SELECT crime_head_cd, modus_operandi, property_value, weapon_used FROM cctns.t_crime_details WHERE fir_id = $1", [raw]);
        const sec = await c.query("SELECT act_cd, section_cd FROM cctns.t_fir_act_section WHERE fir_id = $1 ORDER BY act_cd, section_cd", [raw]);
        const per = await c.query(
          `SELECT p.person_id, p.name_en, p.name_te, p.gender_cd, p.age_yrs, p.dist_cd,
                  right(p.uid_no, 4) AS uid_no_masked, right(p.mobile_no, 4) AS mobile_no_masked, fp.role_cd${identifiers ? ", p.mobile_no, p.uid_no" : ""}
             FROM cctns.t_fir_person fp JOIN cctns.t_person p USING (person_id) WHERE fp.fir_id = $1 ORDER BY fp.role_cd, p.person_id`,
          [raw],
        );
        const arr = await c.query(`SELECT arrest_id, person_id, arrest_type_cd, ${ts("arrest_dt")} AS arrest_dt, ps_cd FROM cctns.t_arrest WHERE fir_id = $1 ORDER BY arrest_id`, [raw]);
        const sz = await c.query(
          `SELECT seizure_id, property_type_cd, description, quantity, unit_cd, value_inr, ${ts("seizure_dt")} AS seizure_dt FROM cctns.t_property_seizure WHERE fir_id = $1 ORDER BY seizure_id`,
          [raw],
        );
        const fr = await c.query(`SELECT report_type_cd, ${ts("report_dt")} AS report_dt, court_cd FROM cctns.t_final_report WHERE fir_id = $1 ORDER BY final_report_id`, [raw]);
        const dp = await c.query(
          `SELECT d.disposal_id, d.result_cd, ${ts("d.disposal_dt")} AS disposal_dt,
                  COALESCE(json_agg(json_build_object('appeal_dt', to_char(a.appeal_dt, 'YYYY-MM-DD"T"HH24:MI:SS'),
                           'appellate_court', a.appellate_court, 'result_cd', a.result_cd) ORDER BY a.appeal_id)
                           FILTER (WHERE a.appeal_id IS NOT NULL), '[]') AS appeals
             FROM cctns.t_court_disposal d LEFT JOIN cctns.t_appeal a USING (disposal_id) WHERE d.fir_id = $1
            GROUP BY d.disposal_id ORDER BY d.disposal_id`,
          [raw],
        );
        body = {
          fir: {
            fir_id: Number(x.fir_id),
            fir_reg_num: x.fir_reg_num,
            ps_cd: x.ps_cd,
            fir_reg_dt: x.fir_reg_dt,
            info_receipt_dt: x.info_receipt_dt,
            occ_from_dt: x.occ_from_dt,
            occ_to_dt: x.occ_to_dt,
            occ_place_text: x.occ_place_text,
            occ_lat: num(x.occ_lat),
            occ_long: num(x.occ_long),
            occ_geo_prec_cd: x.occ_geo_prec_cd,
            brief_facts: x.brief_facts,
            fir_status_cd: x.fir_status_cd,
            record_version: Number(x.record_version),
            updated_dt: x.updated_dt,
          },
          station: { ps_cd: x.ps_cd, dist_cd: x.dist_cd, ps_name_en: x.ps_name_en, ps_name_te: x.ps_name_te, ps_lat: num(x.ps_lat), ps_long: num(x.ps_long) },
          crime_details: cd.rowCount ? { ...cd.rows[0], property_value: num(cd.rows[0].property_value) } : null,
          act_sections: sec.rows,
          persons: per.rows.map((p) => ({ ...p, person_id: Number(p.person_id), age_yrs: num(p.age_yrs) })),
          arrests: arr.rows.map((a) => ({ ...a, arrest_id: Number(a.arrest_id), person_id: Number(a.person_id) })),
          seizures: sz.rows.map((s) => ({ ...s, seizure_id: Number(s.seizure_id), quantity: num(s.quantity), value_inr: num(s.value_inr) })),
          final_reports: fr.rows,
          court_disposals: dp.rows.map((d) => ({ ...d, disposal_id: Number(d.disposal_id) })),
        };
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
    if (!body) return cctnsError(reply, 404, "CCTNS_NOT_FOUND", "FIR not found");
    const fir = body.fir as { fir_id: number; record_version: number };
    const etag = `"${fir.fir_id}:${fir.record_version}"`;
    reply.header("ETag", etag);
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return body;
  });
}
