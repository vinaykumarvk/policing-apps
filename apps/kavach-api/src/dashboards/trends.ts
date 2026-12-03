// Weekly trends + forecast (LLD FR-011 §7.1, D-3, Q-006, OI-15; API-KAV-AN-001) and the anomaly list (§7.2, API-KAV-AN-002).
// Weeks are IST Mondays everywhere (A-10). STATE / DISTRICT nodes with a top-level head and a serving forecast_sarima read
// FR-010's STL components; every other node (sub-district, range, leaf head, no model or no STL rows) sums the weekly
// per-station counts of analytics.mv_weekly_node_counts over node_path <@ node (components null). Missing weeks → 0.
// Forecasts exist per district only: below district the containing district's forecast is returned and labelled.
import type { Pool } from "pg";
import { containingDistrict, nodeNames, type HierarchyLevel } from "../geo/area";
import { addDays, istWeekStart } from "../geo/time";
import { mvProvenance, mvQuery, servingVersion, type Provenance } from "../routes/fr011-common";

export interface TrendWeek {
  weekStart: string;
  count: number;
  trend: number | null;
  seasonal: number | null;
  resid: number | null;
}

export interface TrendResponse {
  nodePath: string;
  crimeHead: string;
  weeks: TrendWeek[];
  forecast: Array<{ weekStart: string; predicted: number; lower80: number; upper80: number }>;
  forecastScope: { level: "OWN_DISTRICT" | "CONTAINING_DISTRICT" | "NONE"; districtPath: string | null; districtNameEn: string | null; districtNameTe: string | null; labelKey: string };
  provenance: Provenance;
}

const STALE_MS = 26 * 3600_000;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function trends(
  pool: Pool,
  i: { node: string; level: HierarchyLevel; head: string; topLevel: boolean; weeks: number; now: Date },
): Promise<TrendResponse> {
  const W1 = istWeekStart(i.now); // current partial week excluded
  const W0 = addDays(W1, -7 * i.weeks);
  const forecastVersion = await servingVersion(pool, "forecast_sarima");

  let rows: TrendWeek[] = [];
  let stlComputedAt: Date | null = null;
  if ((i.level === "STATE" || i.level === "DISTRICT") && i.topLevel && forecastVersion) {
    const r = await pool.query(
      `SELECT week_start::text AS w, fir_count, trend::float8, seasonal::float8, resid::float8, computed_at FROM analytics.trend_component
        WHERE model_version_id = $1 AND node_path = $2::ltree AND crime_head_cd = $3 AND week_start >= $4::date AND week_start < $5::date
        ORDER BY week_start`,
      [forecastVersion, i.level === "STATE" ? "ap" : i.node, i.head, W0, W1],
    );
    rows = r.rows.map((x: { w: string; fir_count: number; trend: number; seasonal: number; resid: number }) => ({
      weekStart: x.w,
      count: Number(x.fir_count),
      trend: num(x.trend),
      seasonal: num(x.seasonal),
      resid: num(x.resid),
    }));
    for (const x of r.rows as Array<{ computed_at: Date }>) if (!stlComputedAt || x.computed_at > stlComputedAt) stlComputedAt = x.computed_at;
  }
  const fromMv = rows.length === 0;
  if (fromMv) {
    const r = await mvQuery(pool, 
      `SELECT week_start::text AS w, sum(fir_count)::int AS n FROM analytics.mv_weekly_node_counts
        WHERE node_path <@ $1::ltree AND week_start >= $2::date AND week_start < $3::date
          AND (crime_head_cd = $4 OR split_part(crime_head_cd, '_', 1) = $4)
        GROUP BY week_start`,
      [i.node, W0, W1, i.head],
    );
    const byWeek = new Map((r.rows as Array<{ w: string; n: number }>).map((x) => [x.w, x.n]));
    rows = [];
    for (let w = W0; w < W1; w = addDays(w, 7)) rows.push({ weekStart: w, count: byWeek.get(w) ?? 0, trend: null, seasonal: null, resid: null });
  } else {
    const have = new Map(rows.map((x) => [x.weekStart, x]));
    const filled: TrendWeek[] = [];
    for (let w = W0; w < W1; w = addDays(w, 7)) filled.push(have.get(w) ?? { weekStart: w, count: 0, trend: null, seasonal: null, resid: null });
    rows = filled;
  }

  // forecast (top-level head, district or below, serving version)
  let forecast: TrendResponse["forecast"] = [];
  let forecastScope: TrendResponse["forecastScope"] = { level: "NONE", districtPath: null, districtNameEn: null, districtNameTe: null, labelKey: "dashboard.forecast_none" };
  let forecastComputedAt: Date | null = null;
  const belowDistrict = i.level === "SUB_DIVISION" || i.level === "CIRCLE" || i.level === "POLICE_STATION";
  if (forecastVersion && i.topLevel && (i.level === "DISTRICT" || belowDistrict)) {
    const district = i.level === "DISTRICT" ? i.node : await containingDistrict(pool, i.node);
    if (district) {
      const r = await pool.query(
        `SELECT week_start::text AS w, predicted::float8, lower_80::float8, upper_80::float8, computed_at FROM analytics.forecast_result
          WHERE model_version_id = $1 AND district_path = $2::ltree AND crime_head_cd = $3 AND week_start >= $4::date ORDER BY week_start LIMIT 4`,
        [forecastVersion, district, i.head, W1],
      );
      forecast = r.rows.map((x: { w: string; predicted: number; lower_80: number; upper_80: number }) => ({
        weekStart: x.w,
        predicted: Number(x.predicted),
        lower80: Number(x.lower_80),
        upper80: Number(x.upper_80),
      }));
      for (const x of r.rows as Array<{ computed_at: Date }>) if (!forecastComputedAt || x.computed_at > forecastComputedAt) forecastComputedAt = x.computed_at;
      const names = await nodeNames(pool, district);
      forecastScope =
        i.level === "DISTRICT"
          ? { level: "OWN_DISTRICT", districtPath: district, districtNameEn: names.nameEn, districtNameTe: names.nameTe, labelKey: "dashboard.forecast_label" }
          : { level: "CONTAINING_DISTRICT", districtPath: district, districtNameEn: names.nameEn, districtNameTe: names.nameTe, labelKey: "dashboard.forecast_district_only" };
    }
  }

  let provenance: Provenance;
  if (!fromMv || forecast.length > 0) {
    const times = [stlComputedAt, forecastComputedAt].filter((x): x is Date => x !== null);
    const computedAt = times.length ? new Date(Math.max(...times.map((t) => t.getTime()))) : null;
    const mv = fromMv ? await mvProvenance(pool, i.now) : null;
    provenance = {
      datasetProvenance: "synthetic",
      modelVersionId: forecastVersion,
      computedAt: computedAt ? computedAt.toISOString() : mv?.computedAt ?? null,
      stale: (computedAt === null || computedAt.getTime() < i.now.getTime() - STALE_MS) || (mv?.stale ?? false),
    };
  } else {
    provenance = { ...(await mvProvenance(pool, i.now)), modelVersionId: forecastVersion };
  }
  return { nodePath: i.node, crimeHead: i.head, weeks: rows, forecast, forecastScope, provenance };
}
