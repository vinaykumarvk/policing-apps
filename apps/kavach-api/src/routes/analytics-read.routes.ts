// Analytics result reads for dashboards (LLD FR-011 §7; API-KAV-AN-001 trends, API-KAV-AN-002 anomalies; AUTH-KAV-AN-001/002,
// SR-NODE-DESC). Roles dgp … sho. Reads stored FR-010 results and the weekly MV only — never the raw person-level score table (CAV-B09).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { assertWithinScope } from "../auth/principal";
import { levelOf } from "../geo/area";
import { HEAD_FORMAT, type CrimeHeadService } from "../geo/crime-heads";
import { decodeCursor, encodeCursor, isCode, isDateStr } from "../geo/cursor";
import { addDays, daysBetween, isIsoDate, istWeekStart, mondayOf } from "../geo/time";
import { trends } from "../dashboards/trends";
import { OFFICER_ROLES, S, badRequest, installErrorHandler, intParam, mvProvenance, roleGuard, scoped, servingVersion } from "./fr011-common";

export interface AnalyticsReadDeps {
  pool: Pool;
  crimeHeads: CrimeHeadService;
  now: () => Date;
}

export async function registerAnalyticsReadRoutes(app: FastifyInstance, deps: AnalyticsReadDeps): Promise<void> {
  await app.register(async (scope) => {
    installErrorHandler(scope);
    const guard = { preValidation: roleGuard(OFFICER_ROLES) };

    // API-KAV-AN-001 (Q-006, OI-15)
    scope.get(
      "/api/v1/analytics/trends",
      { ...guard, schema: { querystring: { type: "object", additionalProperties: false, required: ["nodePath", "crimeHead"], properties: { nodePath: S.nodePath, crimeHead: S.head, weeks: S.int } } } },
      async (req: FastifyRequest) => {
        const { scope: sc } = scoped(req);
        const q = req.query as { nodePath: string; crimeHead: string; weeks?: string };
        assertWithinScope(q.nodePath, sc);
        if (!HEAD_FORMAT.test(q.crimeHead)) throw badRequest("crimeHead is not a crime-head code");
        if ((await deps.crimeHeads.isKnown(q.crimeHead)) === false) throw badRequest("crimeHead is not a known crime head");
        const weeks = intParam(q.weeks, "weeks", 104, 8, 260);
        const level = await levelOf(deps.pool, q.nodePath);
        return trends(deps.pool, { node: q.nodePath, level, head: q.crimeHead, topLevel: !q.crimeHead.includes("_"), weeks, now: deps.now() });
      },
    );

    // API-KAV-AN-002
    scope.get(
      "/api/v1/analytics/anomalies",
      {
        ...guard,
        schema: {
          querystring: {
            type: "object",
            additionalProperties: false,
            required: ["areaPath"],
            properties: { areaPath: S.nodePath, fromWeek: S.date, toWeek: S.date, limit: S.int, cursor: S.cursor },
          },
        },
      },
      async (req: FastifyRequest) => {
        const { scope: sc } = scoped(req);
        const q = req.query as { areaPath: string; fromWeek?: string; toWeek?: string; limit?: string; cursor?: string };
        assertWithinScope(q.areaPath, sc);
        const now = deps.now();
        if ((q.fromWeek && !isIsoDate(q.fromWeek)) || (q.toWeek && !isIsoDate(q.toWeek))) throw badRequest("fromWeek / toWeek must be calendar dates");
        const toWeek = q.toWeek ? mondayOf(q.toWeek) : istWeekStart(now);
        const fromWeek = q.fromWeek ? mondayOf(q.fromWeek) : addDays(toWeek, -21);
        const span = daysBetween(fromWeek, toWeek);
        if (span < 0 || span / 7 + 1 > 52) throw badRequest("fromWeek must not be after toWeek and the span at most 52 weeks");
        const limit = intParam(q.limit, "limit", 50, 1, 200);
        const cur = q.cursor
          ? decodeCursor(q.cursor, { w: isDateStr, s: (v) => typeof v === "string" && /^-?\d{1,4}(\.\d{1,10})?$/.test(v), p: isCode, h: isCode })
          : null;
        const version = await servingVersion(deps.pool, "anomaly_iforest");
        const provenance = { ...(await mvProvenance(deps.pool, now)), modelVersionId: version };
        if (!version) return { items: [], provenance, nextCursor: null };
        const r = await deps.pool.query(
          `SELECT ar.ps_cd, ar.crime_head_cd, ar.week_start::text AS week_start, ar.score::text AS score, ar.is_anomaly, ar.computed_at
             FROM analytics.anomaly_result ar JOIN kavach.station_scope ss ON ss.ps_cd = ar.ps_cd
            WHERE ar.model_version_id = $1 AND ar.is_anomaly AND ss.node_path <@ $2::ltree AND ss.node_path <@ ANY ($3::ltree[])
              AND ar.week_start >= $4::date AND ar.week_start <= $5::date
              AND ($6::date IS NULL OR (ar.week_start, ar.score, ar.ps_cd, ar.crime_head_cd) < ($6::date, $7::numeric, $8::varchar, $9::varchar))
            ORDER BY ar.week_start DESC, ar.score DESC, ar.ps_cd DESC, ar.crime_head_cd DESC LIMIT $10`,
          [version, q.areaPath, sc, fromWeek, toWeek, cur?.w ?? null, cur?.s ?? null, cur?.p ?? null, cur?.h ?? null, limit + 1],
        );
        type Row = { ps_cd: string; crime_head_cd: string; week_start: string; score: string; is_anomaly: boolean; computed_at: Date };
        const rows = r.rows as Row[];
        const page = rows.slice(0, limit);
        const last = page[page.length - 1];
        const computed = page.reduce<Date | null>((m, x) => (!m || x.computed_at > m ? x.computed_at : m), null);
        return {
          items: page.map((x) => ({ psCd: x.ps_cd, crimeHeadCd: x.crime_head_cd, weekStart: x.week_start, score: Number(x.score), isAnomaly: x.is_anomaly })),
          provenance: computed ? { ...provenance, computedAt: computed.toISOString(), stale: computed.getTime() < now.getTime() - 26 * 3600_000 } : provenance,
          nextCursor: rows.length > limit && last ? encodeCursor({ w: last.week_start, s: last.score, p: last.ps_cd, h: last.crime_head_cd }) : null,
        };
      },
    );
  });
}
