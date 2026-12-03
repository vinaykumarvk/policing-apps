// KAVACH configuration reads used by the FR-011 screens (LLD FR-011 §8; API-KAV-CFG-002, API-KAV-CFG-003).
//   GET /api/v1/kavach/crime-heads       crime-head master (no scope filter: code master, no personal data; Q-008)
//   GET /api/v1/kavach/hierarchy/nodes   scope-limited node picker over kavach.hierarchy_node_ref, with boundary bbox
// Roles per auth-matrix: crime heads → every human kavach role; hierarchy nodes → officers + analyst (SR-NODE-DESC).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { assertWithinScope } from "../auth/principal";
import { LEVELS } from "../geo/area";
import type { CrimeHeadService } from "../geo/crime-heads";
import { OFFICER_ROLES, S, installErrorHandler, intParam, roleGuard, scoped } from "./fr011-common";

export interface KavachConfigRouteDeps {
  pool: Pool;
  crimeHeads: CrimeHeadService;
}

/** LIKE pattern text with %, _ and \ matched literally. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function registerKavachConfigRoutes(app: FastifyInstance, deps: KavachConfigRouteDeps): Promise<void> {
  await app.register(async (scope) => {
    installErrorHandler(scope);

    // API-KAV-CFG-002 (AUTH-KAV-CFG-002: officers, analyst, platform administrator)
    scope.get("/api/v1/kavach/crime-heads", { preValidation: roleGuard([...OFFICER_ROLES, "analyst", "platform_administrator"]) }, async () => {
      const { items } = await deps.crimeHeads.list();
      return { items };
    });

    // API-KAV-CFG-003 (amendment A-1)
    scope.get(
      "/api/v1/kavach/hierarchy/nodes",
      {
        preValidation: roleGuard([...OFFICER_ROLES, "analyst"]),
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              q: { type: "string", minLength: 2, maxLength: 100 },
              under: S.nodePath,
              level: { type: "string", enum: [...LEVELS] },
              limit: S.int,
            },
          },
        },
      },
      async (req: FastifyRequest) => {
        const { scope: sc } = scoped(req);
        const q = req.query as { q?: string; under?: string; level?: string; limit?: string };
        if (q.under !== undefined) assertWithinScope(q.under, sc);
        const limit = intParam(q.limit, "limit", 50, 1, 200);
        const r = await deps.pool.query(
          `SELECT h.node_path::text AS node_path, h.level, h.code, h.name_en, h.name_te,
                  (SELECT CASE WHEN b IS NULL THEN NULL ELSE ARRAY[ST_XMin(b), ST_YMin(b), ST_XMax(b), ST_YMax(b)] END
                     FROM (SELECT ST_Extent(ab.geom)::box2d AS b FROM analytics.area_boundary ab WHERE ab.node_path <@ h.node_path) x) AS bbox
             FROM kavach.hierarchy_node_ref h
            WHERE h.node_path <@ ANY ($1::ltree[]) AND ($2::ltree IS NULL OR h.node_path <@ $2::ltree)
              AND ($3::text IS NULL OR h.name_en ILIKE '%' || $3 || '%' OR h.name_te ILIKE '%' || $3 || '%' OR h.code ILIKE $3 || '%')
              AND ($4::text IS NULL OR h.level = $4)
            ORDER BY nlevel(h.node_path), h.name_en, h.node_path
            LIMIT $5`,
          [sc, q.under ?? null, q.q === undefined ? null : escapeLike(q.q), q.level ?? null, limit],
        );
        return {
          items: r.rows.map((x: { node_path: string; level: string; code: string; name_en: string; name_te: string; bbox: number[] | null }) => ({
            nodePath: x.node_path,
            level: x.level,
            code: x.code,
            nameEn: x.name_en,
            nameTe: x.name_te,
            bbox: x.bbox ? x.bbox.map(Number) : null,
          })),
        };
      },
    );
  });
}
