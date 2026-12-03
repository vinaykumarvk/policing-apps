// Role-dashboard KPI computation (LLD FR-011 §6.3 Q-A..Q-H, D-12..D-14; CAV-002; AC-011-3; NFR-3).
// N = the requested node (already checked within the caller's scope, so every `node_path <@ N` filter is inside scope —
// the MVs carry no RLS). A tile whose source is unavailable (no APPROVED model, no stored batch, query failure) answers
// value null — never 0 (D-12). Node tiles are cached in process for 30 s keyed (level, node, from, to) (D-14).
import type { Pool } from "pg";
import { usablePayload } from "@puda/ai-signoff";
import { addDays, currentShift, istWeekStart } from "../geo/time";
import { containingDistrict } from "../geo/area";
import { storedLayer } from "../map/stored-layers";
import { servingVersion } from "../routes/fr011-common";
import type { DashboardLevel, Kpi } from "./kpi-sets";

export interface TileValue {
  value: unknown;
  baseline: unknown;
}

export interface KpiContext {
  pool: Pool;
  level: DashboardLevel;
  node: string;
  /** [F, T) of the period and the previous equal window start F − S */
  F: Date;
  T: Date;
  P: Date;
  now: Date;
  scope: string[];
  warn: (message: string, fields?: Record<string, unknown>) => void;
}

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

async function qa(c: KpiContext) {
  const r = await c.pool.query(
    `SELECT count(*) FILTER (WHERE registered_at_utc >= $2 AND registered_at_utc < $3)::int AS fir_count,
            count(*) FILTER (WHERE registered_at_utc >= $4 AND registered_at_utc < $2)::int AS fir_count_prev,
            count(*) FILTER (WHERE registered_at_utc <= $3::timestamptz - interval '60 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $3))::int AS pend60,
            count(*) FILTER (WHERE registered_at_utc <= $2::timestamptz - interval '60 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $2))::int AS pend60_prev,
            count(*) FILTER (WHERE registered_at_utc <= $3::timestamptz - interval '90 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $3))::int AS pend90,
            count(*) FILTER (WHERE registered_at_utc <= $2::timestamptz - interval '90 days' AND (final_report_at_utc IS NULL OR final_report_at_utc > $2))::int AS pend90_prev,
            count(*) FILTER (WHERE geo_precision = 'NONE' AND registered_at_utc >= $2 AND registered_at_utc < $3)::int AS geo_none,
            count(*) FILTER (WHERE geo_precision = 'NONE' AND registered_at_utc >= $4 AND registered_at_utc < $2)::int AS geo_none_prev
       FROM analytics.mv_fir_kpi WHERE node_path <@ $1::ltree`,
    [c.node, c.F, c.T, c.P],
  );
  return r.rows[0];
}

async function qb(c: KpiContext): Promise<TileValue> {
  const r = await c.pool.query(
    `SELECT count(*) FILTER (WHERE a >= $2 AND a < $3)::int AS arrests, count(*) FILTER (WHERE a >= $4 AND a < $2)::int AS arrests_prev
       FROM analytics.mv_fir_kpi k CROSS JOIN LATERAL unnest(k.arrest_at_utc) AS a
      WHERE k.node_path <@ $1::ltree AND a >= $4 AND a < $3`,
    [c.node, c.F, c.T, c.P],
  );
  return { value: n(r.rows[0]?.arrests), baseline: n(r.rows[0]?.arrests_prev) };
}

async function qc(c: KpiContext): Promise<TileValue> {
  const r = await c.pool.query(
    `SELECT crime_head_cd, count(*)::int AS n, (sum(count(*)) OVER ())::int AS total
       FROM analytics.mv_fir_kpi WHERE node_path <@ $1::ltree AND registered_at_utc >= $2 AND registered_at_utc < $3
      GROUP BY crime_head_cd ORDER BY n DESC, crime_head_cd`,
    [c.node, c.F, c.T],
  );
  const rows = r.rows as Array<{ crime_head_cd: string; n: number; total: number }>;
  const total = rows[0]?.total ?? 0;
  return {
    value: { total, items: rows.slice(0, 5).map((x) => ({ code: x.crime_head_cd, count: x.n, share: total ? Math.round((x.n / total) * 1000) / 1000 : 0 })) },
    baseline: null,
  };
}

async function qd(c: KpiContext): Promise<TileValue> {
  const r = await c.pool.query("SELECT count(*)::int AS n FROM kavach.alert WHERE status = 'OPEN' AND node_path <@ $1::ltree", [c.node]);
  return { value: n(r.rows[0]?.n), baseline: null };
}

async function qe(c: KpiContext): Promise<TileValue> {
  const v = await servingVersion(c.pool, "anomaly_iforest");
  if (!v) return { value: null, baseline: null };
  const r = await c.pool.query(
    `SELECT count(*)::int AS n FROM analytics.anomaly_result ar JOIN kavach.station_scope ss ON ss.ps_cd = ar.ps_cd
      WHERE ar.model_version_id = $2 AND ar.is_anomaly AND ar.week_start >= $3::date AND ss.node_path <@ $1::ltree`,
    [c.node, v, addDays(istWeekStart(c.now), -21)],
  );
  return { value: n(r.rows[0]?.n), baseline: null };
}

async function hotspotsActive(c: KpiContext): Promise<TileValue> {
  const res = await storedLayer(c.pool, { area: c.node, windowDays: 30, method: "DBSCAN", head: null, scope: c.scope, now: c.now, onDemand: null });
  return { value: res.found ? res.features.length : null, baseline: null };
}

async function qf(c: KpiContext): Promise<TileValue> {
  const v = await servingVersion(c.pool, "forecast_sarima");
  if (!v) return { value: null, baseline: null };
  const top = await c.pool.query(
    `SELECT top_head FROM analytics.mv_fir_kpi WHERE node_path <@ $1::ltree AND registered_at_utc >= $2 AND registered_at_utc < $3
      GROUP BY top_head ORDER BY count(*) DESC, top_head LIMIT 1`,
    [c.node, c.F, c.T],
  );
  const head: string | undefined = top.rows[0]?.top_head;
  if (!head) return { value: null, baseline: null };
  const week0 = istWeekStart(c.now);
  if (c.level === "STATE" || c.level === "RANGE") {
    const r = await c.pool.query(
      `SELECT week_start::text AS w, sum(predicted)::numeric(12,2)::float8 AS predicted FROM analytics.forecast_result
        WHERE model_version_id = $1 AND district_path <@ $2::ltree AND crime_head_cd = $3 AND week_start >= $4::date
        GROUP BY week_start ORDER BY week_start LIMIT 4`,
      [v, c.node, head, week0],
    );
    if (!r.rowCount) return { value: null, baseline: null };
    return {
      value: {
        crimeHead: head,
        scope: "SUM_OF_DISTRICTS",
        districtPath: null,
        weeks: r.rows.map((x: { w: string; predicted: number }) => ({ weekStart: x.w, predicted: Number(x.predicted), lower80: null, upper80: null })),
      },
      baseline: null,
    };
  }
  const own = c.level === "DISTRICT";
  const district = own ? c.node : await containingDistrict(c.pool, c.node);
  if (!district) return { value: null, baseline: null };
  const r = await c.pool.query(
    `SELECT week_start::text AS w, predicted::float8, lower_80::float8, upper_80::float8 FROM analytics.forecast_result
      WHERE model_version_id = $1 AND district_path = $2::ltree AND crime_head_cd = $3 AND week_start >= $4::date ORDER BY week_start LIMIT 4`,
    [v, district, head, week0],
  );
  if (!r.rowCount) return { value: null, baseline: null };
  return {
    value: {
      crimeHead: head,
      scope: own ? "OWN_DISTRICT" : "CONTAINING_DISTRICT",
      districtPath: district,
      weeks: r.rows.map((x: { w: string; predicted: number; lower_80: number; upper_80: number }) => ({
        weekStart: x.w,
        predicted: Number(x.predicted),
        lower80: Number(x.lower_80),
        upper80: Number(x.upper_80),
      })),
    },
    baseline: null,
  };
}

async function qg(c: KpiContext): Promise<TileValue> {
  const { shiftDate, shift } = currentShift(c.now);
  const r = await c.pool.query(
    `SELECT CASE WHEN i.recommendation_id IS NOT NULL THEN 'ISSUED'
                 WHEN o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED') THEN 'SIGNED'
                 WHEN o.status = 'REJECTED' THEN 'REJECTED'
                 WHEN o.status = 'EXPIRED' OR (o.status = 'PENDING_REVIEW' AND o.expires_at <= now()) THEN 'EXPIRED'
                 ELSE 'PENDING_SIGNOFF' END AS rstatus, count(*)::int AS n
       FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
       LEFT JOIN kavach.recommendation_issue i ON i.recommendation_id = r.recommendation_id
      WHERE r.district_path <@ $1::ltree AND r.shift_date = $2::date AND r.shift = $3 GROUP BY 1`,
    [c.node, shiftDate, shift],
  );
  const v: Record<string, unknown> = { shiftDate, shift, PENDING_SIGNOFF: 0, SIGNED: 0, REJECTED: 0, EXPIRED: 0, ISSUED: 0 };
  for (const x of r.rows as Array<{ rstatus: string; n: number }>) v[x.rstatus] = x.n;
  return { value: v, baseline: null };
}

async function qh(c: KpiContext): Promise<TileValue> {
  const { shiftDate, shift } = currentShift(c.now);
  const r = await c.pool.query(
    `SELECT r.recommendation_id, r.output_id, r.expires_at, i.issued_by, i.issued_at, a.rank_no, a.ps_cd, a.beat_officers, a.vehicles,
            ST_AsGeoJSON(a.cell_geom, 6)::json AS cell_geom, o.status AS output_status
       FROM kavach.recommendation_issue i
       JOIN kavach.recommendation r ON r.recommendation_id = i.recommendation_id
       JOIN ai_output o ON o.output_id = r.output_id
       JOIN kavach.recommendation_area a ON a.recommendation_id = r.recommendation_id
       JOIN kavach.station_scope ss ON ss.ps_cd = a.ps_cd
      WHERE r.shift_date = $2::date AND r.shift = $3 AND ss.node_path <@ $1::ltree
      ORDER BY r.recommendation_id, a.rank_no`,
    [c.node, shiftDate, shift],
  );
  type Row = { recommendation_id: string; output_id: string; expires_at: Date; issued_by: string; issued_at: Date; rank_no: number; ps_cd: string; beat_officers: number; vehicles: number; cell_geom: unknown; output_status: string };
  const plans = new Map<string, { recommendationId: string; expiresAt: string; issuedBy: string; issuedAt: string; areas: Array<Record<string, unknown>>; modified: Map<number, Record<string, unknown>> | null; outputId: string; status: string }>();
  for (const x of r.rows as Row[]) {
    let p = plans.get(x.recommendation_id);
    if (!p) {
      p = { recommendationId: x.recommendation_id, expiresAt: x.expires_at.toISOString(), issuedBy: x.issued_by, issuedAt: x.issued_at.toISOString(), areas: [], modified: null, outputId: x.output_id, status: x.output_status };
      plans.set(x.recommendation_id, p);
    }
    p.areas.push({ rankNo: x.rank_no, psCd: x.ps_cd, beatOfficers: x.beat_officers, vehicles: x.vehicles, cellGeom: x.cell_geom });
  }
  // SIGNED_MODIFIED: the effective allocation is the signed modified payload (LLD FR-014 §5.4)
  const modified = [...plans.values()].filter((p) => p.status === "SIGNED_MODIFIED");
  if (modified.length > 0) {
    const client = await c.pool.connect();
    try {
      for (const p of modified) {
        const up = (await usablePayload(client, p.outputId)).payload as { areas?: Array<Record<string, unknown>> };
        const byRank = new Map((up.areas ?? []).map((a) => [Number(a.rankNo ?? a.rank_no), a]));
        for (const a of p.areas) {
          const m = byRank.get(Number(a.rankNo));
          if (!m) continue;
          const officers = m.beatOfficers ?? m.beat_officers ?? m.officers;
          const vehicles = m.vehicles;
          if (typeof officers === "number") a.beatOfficers = officers;
          if (typeof vehicles === "number") a.vehicles = vehicles;
        }
      }
    } finally {
      client.release();
    }
  }
  return {
    value: {
      shiftDate,
      shift,
      plans: [...plans.values()].map((p) => ({ recommendationId: p.recommendationId, expiresAt: p.expiresAt, issuedBy: p.issuedBy, issuedAt: p.issuedAt, areas: p.areas })),
    },
    baseline: null,
  };
}

/** Node tiles of a KPI set (PENDING_SIGNOFFS is per user and computed by the route). */
export async function computeNodeTiles(c: KpiContext, kpis: readonly Kpi[]): Promise<Map<Kpi, TileValue>> {
  const out = new Map<Kpi, TileValue>();
  const want = new Set(kpis);
  const guard = async (names: Kpi[], f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      c.warn("dashboard tile failed", { kpis: names, node: c.node, error: (e as Error).message });
      for (const k of names) out.set(k, { value: null, baseline: null });
    }
  };
  const aKpis: Kpi[] = ["FIR_COUNT", "PENDENCY_60", "PENDENCY_90", "GEO_UNRESOLVED"];
  const jobs: Array<Promise<void>> = [];
  if (aKpis.some((k) => want.has(k))) {
    jobs.push(
      guard(aKpis, async () => {
        const a = await qa(c);
        out.set("FIR_COUNT", { value: n(a.fir_count), baseline: n(a.fir_count_prev) });
        out.set("PENDENCY_60", { value: n(a.pend60), baseline: n(a.pend60_prev) });
        out.set("PENDENCY_90", { value: n(a.pend90), baseline: n(a.pend90_prev) });
        out.set("GEO_UNRESOLVED", { value: n(a.geo_none), baseline: n(a.geo_none_prev) });
      }),
    );
  }
  const single: Array<[Kpi, (c: KpiContext) => Promise<TileValue>]> = [
    ["ARRESTS", qb],
    ["CRIME_HEAD_MIX", qc],
    ["OPEN_ALERTS", qd],
    ["ANOMALIES", qe],
    ["HOTSPOTS_ACTIVE", hotspotsActive],
    ["FORECAST_4W", qf],
    ["RECO_STATUS", qg],
    ["ISSUED_PLAN", qh],
  ];
  for (const [k, f] of single) if (want.has(k)) jobs.push(guard([k], async () => void out.set(k, await f(c))));
  await Promise.all(jobs);
  return out;
}

/** D-14 tile cache: 30 s per (level, node, from, to). */
export function createTileCache(now: () => number, ttlMs = 30_000) {
  const m = new Map<string, { at: number; tiles: Map<Kpi, TileValue> }>();
  return {
    get(key: string): Map<Kpi, TileValue> | null {
      const hit = m.get(key);
      if (!hit) return null;
      if (now() - hit.at >= ttlMs) {
        m.delete(key);
        return null;
      }
      return hit.tiles;
    },
    set(key: string, tiles: Map<Kpi, TileValue>): void {
      if (m.size > 5000) m.clear();
      m.set(key, { at: now(), tiles });
    },
  };
}

