// Enrichment rules — pure functions (LLD FR-009 §5.1, §5.2; requirements §0.6 geo/time rule; AC-009-3; §5 row 5;
// LLD FR-010 D-5 accused facts).
import type { CctnsFirDetail } from "@puda/api-integrations";
import { cellToParent, latLngToCell } from "h3-js";
import type { FirEventRow } from "./alert-hook";
import { EnrichmentError } from "./errors";

const IST_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const IST_OFFSET_MS = 5.5 * 3600 * 1000;

/** "YYYY-MM-DDTHH:mm:ss" (optional ".fff") read as IST (+05:30) → UTC Date; any other shape throws. */
export function istToUtc(local: string): Date {
  const m = IST_RE.exec(local);
  if (!m) throw new Error("istToUtc: expected YYYY-MM-DDTHH:mm:ss[.fff] (IST, no zone)");
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  const utc = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const back = new Date(utc);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    throw new Error("istToUtc: not a valid calendar date-time");
  }
  return new Date(utc - IST_OFFSET_MS);
}

/** IST hour (0..23) of a CCTNS local date-time text. */
export function istHour(local: string): number {
  const m = IST_RE.exec(local);
  if (!m) throw new Error("istHour: bad date-time");
  return Number(m[4]);
}

/** AP bounding box (§5.2): values outside are treated as absent. */
export function inAp(lat: number | null | undefined, lon: number | null | undefined): boolean {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return lat >= 12.5 && lat <= 19.5 && lon >= 76.5 && lon <= 85.0;
}

export interface GeoResult {
  lon: number | null;
  lat: number | null;
  geo_precision: "OCCURRENCE" | "STATION" | "NONE";
  /** true when the FIR said 'O' but its coordinates were missing / outside AP (log GEO_OCCURRENCE_FALLBACK) */
  occurrenceFallback: boolean;
}

export function resolveGeo(fir: CctnsFirDetail["fir"], station: CctnsFirDetail["station"]): GeoResult {
  const occ = fir.occ_geo_prec_cd === "O";
  if (occ && inAp(fir.occ_lat, fir.occ_long)) {
    return { lon: fir.occ_long as number, lat: fir.occ_lat as number, geo_precision: "OCCURRENCE", occurrenceFallback: false };
  }
  if (station && inAp(station.ps_lat, station.ps_long)) {
    return { lon: station.ps_long as number, lat: station.ps_lat as number, geo_precision: "STATION", occurrenceFallback: occ };
  }
  return { lon: null, lat: null, geo_precision: "NONE", occurrenceFallback: occ };
}

/** analytics.fir_event row from the fetched (current) FIR detail — its record_version, never the event's (D-9.5). */
export function buildFirEventRow(d: CctnsFirDetail, scope: { node_path: string }): FirEventRow & { occurrenceFallback: boolean } {
  const crime = d.crime_details?.crime_head_cd;
  if (!crime) throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "CRIME_DETAILS_MISSING", true);
  let registered: Date;
  let occurred: Date | null;
  try {
    registered = istToUtc(d.fir.fir_reg_dt);
    occurred = d.fir.occ_from_dt ? istToUtc(d.fir.occ_from_dt) : null;
  } catch {
    // not a declared reason code (error-taxonomy reason_codes): a plain DLQ error_message text (TG-ERROR-CLOSURE)
    throw new EnrichmentError("EVENT_ENRICHMENT_FAILED", "fir date/time is not an IST timestamp", false);
  }
  const geo = resolveGeo(d.fir, d.station);
  // LLD FR-011 D-1 / F-014: KPI facts (earliest final report, every arrest/surrender, IST → UTC) and H3 cells of geom
  const facts = kpiFacts(d);
  const h3r8 = geo.lat !== null && geo.lon !== null ? latLngToCell(geo.lat, geo.lon, 8) : null;
  return {
    fir_id: d.fir.fir_id,
    record_version: d.fir.record_version,
    registered_at_utc: registered,
    occurred_at_utc: occurred,
    ps_cd: d.fir.ps_cd,
    node_path: scope.node_path,
    crime_head_cd: crime,
    lon: geo.lon,
    lat: geo.lat,
    geo_precision: geo.geo_precision,
    occurrenceFallback: geo.occurrenceFallback,
    fir_status_cd: typeof d.fir.fir_status_cd === "string" ? d.fir.fir_status_cd : null,
    final_report_at_utc: facts.finalReportAt,
    arrest_at_utc: facts.arrests,
    h3_r8: h3r8,
    h3_r7: h3r8 ? cellToParent(h3r8, 7) : null,
  };
}

/** F-014 facts: earliest final report and the sorted arrest/surrender times (unparseable timestamps are skipped). */
export function kpiFacts(d: CctnsFirDetail): { finalReportAt: Date | null; arrests: Date[] } {
  const asUtc = (v: unknown): Date | null => {
    if (typeof v !== "string") return null;
    try {
      return istToUtc(v.replace(" ", "T"));
    } catch {
      return null;
    }
  };
  const reports = (Array.isArray(d.final_reports) ? d.final_reports : []) as Array<{ report_dt?: unknown }>;
  const reportTimes = reports.map((r) => asUtc(r?.report_dt)).filter((x): x is Date => x !== null);
  const arrests = ((Array.isArray(d.arrests) ? d.arrests : []) as Array<{ arrest_dt?: unknown }>)
    .map((a) => asUtc(a?.arrest_dt))
    .filter((x): x is Date => x !== null)
    .sort((x, y) => x.getTime() - y.getTime());
  const finalReportAt = reportTimes.length ? new Date(Math.min(...reportTimes.map((t) => t.getTime()))) : null;
  return { finalReportAt, arrests };
}

export interface AccusedFact {
  person_ref: string;
  age_yrs: number | null;
  gender_cd: "M" | "F" | "T" | "U";
  co_accused_count: number;
}

/** LLD FR-010 D-5 inputs: one fact per ACC person; weapon and night flags of the FIR version. */
export function accusedFacts(d: CctnsFirDetail): { persons: AccusedFact[]; weaponFlag: boolean; nightFlag: boolean } {
  const acc = (d.persons ?? []).filter((p) => p.role_cd === "ACC");
  const persons = acc.map((p) => ({
    person_ref: String(p.person_id),
    age_yrs: typeof p.age_yrs === "number" && Number.isFinite(p.age_yrs) ? Math.round(p.age_yrs) : null,
    gender_cd: (["M", "F", "T"].includes(String(p.gender_cd)) ? p.gender_cd : "U") as AccusedFact["gender_cd"],
    co_accused_count: Math.max(0, acc.length - 1),
  }));
  const weaponFlag = String(d.crime_details?.weapon_used ?? "").trim() !== "";
  const when = d.fir.occ_from_dt ?? d.fir.fir_reg_dt;
  let nightFlag = false;
  try {
    const h = istHour(when);
    nightFlag = h >= 22 || h <= 5;
  } catch {
    nightFlag = false;
  }
  return { persons, weaponFlag, nightFlag };
}
