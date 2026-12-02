/**
 * GET /cctns/v1/persons — cctnsSearchPersons (LLD FR-003 §4.5, D-9): one item per (person, role); uid_no/mobile_no
 * masked to the last 4 digits; name is a prefix match (LIKE metacharacters escaped).
 */
import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import type pg from "pg";
import { cctnsError } from "../errors";
import { PageTokenError, decodeToken, encodeToken } from "../paging";

export const personSearchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 3, maxLength: 100 },
    gender_cd: { type: "string", enum: ["M", "F", "T", "U"] },
    dist_cd: { type: "string", maxLength: 8 },
    role_cd: { type: "string", enum: ["ACC", "VIC", "COMP", "WIT"] },
    fir_id: { type: "integer", minimum: 1, maximum: 9007199254740991 },
    page_size: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    page_token: { type: "string", maxLength: 200 },
  },
} as const;

export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => "\\" + c);
const isKey = (k: unknown): k is [number, string] => Array.isArray(k) && k.length === 2 && Number.isSafeInteger(k[0]) && typeof k[1] === "string" && k[1].length <= 4;

export async function personRoutes(app: FastifyInstance, deps: { pool: pg.Pool; guard: preHandlerHookHandler }): Promise<void> {
  app.get("/cctns/v1/persons", { preHandler: deps.guard, schema: { querystring: personSearchSchema } }, async (req, reply) => {
    const q = req.query as Record<string, string | number | undefined>;
    const filters = { name: q.name, gender_cd: q.gender_cd, dist_cd: q.dist_cd, role_cd: q.role_cd, fir_id: q.fir_id };
    let key: [number, string] = [0, ""];
    if (q.page_token !== undefined) {
      try {
        key = decodeToken(String(q.page_token), filters, isKey);
      } catch (e) {
        if (e instanceof PageTokenError) return cctnsError(reply, 400, "VALIDATION_ERROR", e.message, { details: { field: "page_token", rule: "filters" } });
        throw e;
      }
    }
    const pageSize = Number(q.page_size ?? 50);
    const r = await deps.pool.query(
      `SELECT p.person_id, p.name_en, p.name_te, p.gender_cd, p.age_yrs, p.dist_cd,
              right(p.uid_no, 4) AS uid_no_masked, right(p.mobile_no, 4) AS mobile_no_masked, x.role_cd
         FROM (SELECT DISTINCT person_id, role_cd FROM cctns.t_fir_person
                WHERE ($6::bigint IS NULL OR fir_id = $6) AND ($5::varchar IS NULL OR role_cd = $5)) x
         JOIN cctns.t_person p USING (person_id)
        WHERE (p.person_id, x.role_cd) > ($1::bigint, $2::varchar)
          AND ($3::text IS NULL OR p.name_en ILIKE $3 || '%' ESCAPE '\\' OR p.name_te LIKE $3 || '%' ESCAPE '\\')
          AND ($4::char IS NULL OR p.gender_cd = $4)
          AND ($7::varchar IS NULL OR p.dist_cd = $7)
        ORDER BY p.person_id, x.role_cd
        LIMIT $8 + 1`,
      [key[0], key[1], q.name !== undefined ? escapeLike(String(q.name)) : null, q.gender_cd ?? null, q.role_cd ?? null, q.fir_id ?? null, q.dist_cd ?? null, pageSize],
    );
    const more = r.rows.length > pageSize;
    const rows = (more ? r.rows.slice(0, pageSize) : r.rows).map((p) => ({ ...p, person_id: Number(p.person_id), age_yrs: p.age_yrs === null ? null : Number(p.age_yrs) }));
    const last = rows[rows.length - 1];
    return { page_size: pageSize, next_page_token: more ? encodeToken([last.person_id, last.role_cd], filters) : null, items: rows };
  });
}
