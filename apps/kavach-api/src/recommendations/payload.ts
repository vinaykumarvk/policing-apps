// AN-005 answer checks and the PATROL_RECOMMENDATION output payload (LLD FR-014 §4, §5.1 step 5, §5.6).
// The analytics answer is checked as untrusted input: any shape defect, a station outside the district, a station
// neither in the strength snapshot nor marked NO_STRENGTH_DATA, or an allocation above the snapshot strength is an
// analytics defect → 500 INTERNAL_ERROR, nothing created.
import { CELL_DEG, HALF_LIFE_DAYS, LOOKBACK_DAYS, MAX_OFFICERS_PER_CELL, MAX_VEHICLES_PER_CELL } from "./constants";
import type { Shift } from "./shift";

/** Error with the contract envelope extras (details, Retry-After). */
export class RecoHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly extra: { details?: Record<string, unknown>; reason?: string; retryAfterS?: number } = {},
  ) {
    super(message);
    this.name = "RecoHttpError";
  }
}

export interface Reason {
  code: string;
  [k: string]: unknown;
}

export interface PlanArea {
  rankNo: number;
  psCd: string;
  cellGeom: { type: "Polygon"; coordinates: number[][][] };
  predictedRisk: number;
  beatOfficers: number;
  vehicles: number;
  reasons: Reason[];
}

export interface StrengthSnapshot {
  psCd: string;
  beatOfficers: number;
  vehicles: number;
  isSynthetic: boolean;
}

export interface An005Answer {
  modelVersionId: string;
  areas: PlanArea[];
  stations: StrengthSnapshot[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PS_RE = /^[A-Za-z0-9_]{1,12}$/;
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const defect = (why: string) => new RecoHttpError(500, "INTERNAL_ERROR", `analytics answer rejected: ${why}`);

function checkRing(geom: unknown): PlanArea["cellGeom"] {
  const g = geom as { type?: unknown; coordinates?: unknown };
  if (!g || g.type !== "Polygon" || !Array.isArray(g.coordinates) || g.coordinates.length !== 1) throw defect("cellGeom");
  const ring = g.coordinates[0];
  if (!Array.isArray(ring) || ring.length !== 5) throw defect("cellGeom ring");
  for (const p of ring) {
    if (!Array.isArray(p) || p.length !== 2 || !p.every((x) => typeof x === "number" && Number.isFinite(x))) throw defect("cellGeom point");
    if (p[0] < 76 || p[0] > 86 || p[1] < 12 || p[1] > 20) throw defect("cellGeom outside AP");
  }
  return { type: "Polygon", coordinates: [ring.map((p: number[]) => [p[0], p[1]])] };
}

function checkReasons(v: unknown): Reason[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 10) throw defect("reasons");
  return v.map((r) => {
    if (!r || typeof r !== "object" || Array.isArray(r) || typeof (r as Reason).code !== "string") throw defect("reason");
    return r as Reason;
  });
}

/** Shape + consistency of an AN-005 answer; `districtStations` = ps_cd of the district (kavach.station_scope). */
export function checkAnswer(raw: unknown, topN: number, districtStations: ReadonlySet<string>): An005Answer {
  const a = raw as { modelVersionId?: unknown; areas?: unknown; stations?: unknown };
  if (!a || typeof a !== "object" || typeof a.modelVersionId !== "string" || !UUID_RE.test(a.modelVersionId)) throw defect("modelVersionId");
  if (!Array.isArray(a.areas) || a.areas.length > topN || !Array.isArray(a.stations)) throw defect("areas/stations");
  const stations: StrengthSnapshot[] = a.stations.map((s: unknown) => {
    const x = s as Record<string, unknown>;
    if (!x || typeof x.psCd !== "string" || !PS_RE.test(x.psCd) || !isInt(x.beatOfficers, 0, 10_000) || !isInt(x.vehicles, 0, 10_000) || typeof x.isSynthetic !== "boolean") {
      throw defect("station");
    }
    if (!districtStations.has(x.psCd)) throw defect("station outside the district");
    return { psCd: x.psCd, beatOfficers: x.beatOfficers, vehicles: x.vehicles, isSynthetic: x.isSynthetic };
  });
  const byPs = new Map(stations.map((s) => [s.psCd, s]));
  if (byPs.size !== stations.length) throw defect("duplicate station");
  const areas: PlanArea[] = a.areas.map((v: unknown, k: number) => {
    const x = v as Record<string, unknown>;
    if (!x || !isInt(x.rankNo, 1, 50) || x.rankNo !== k + 1) throw defect("rankNo");
    if (typeof x.psCd !== "string" || !PS_RE.test(x.psCd) || !districtStations.has(x.psCd)) throw defect("area station outside the district");
    if (typeof x.predictedRisk !== "number" || !(x.predictedRisk >= 0 && x.predictedRisk <= 1)) throw defect("predictedRisk");
    if (!isInt(x.beatOfficers, 0, MAX_OFFICERS_PER_CELL) || !isInt(x.vehicles, 0, MAX_VEHICLES_PER_CELL)) throw defect("allocation");
    const reasons = checkReasons(x.reasons);
    if (!byPs.has(x.psCd) && !reasons.some((r) => r.code === "NO_STRENGTH_DATA")) throw defect("station without strength or NO_STRENGTH_DATA");
    if (!byPs.has(x.psCd) && (x.beatOfficers !== 0 || x.vehicles !== 0)) throw defect("allocation without strength");
    return {
      rankNo: x.rankNo,
      psCd: x.psCd,
      cellGeom: checkRing(x.cellGeom),
      predictedRisk: Math.round(x.predictedRisk * 1e5) / 1e5,
      beatOfficers: x.beatOfficers,
      vehicles: x.vehicles,
      reasons,
    };
  });
  for (let k = 1; k < areas.length; k++) if (areas[k].predictedRisk > areas[k - 1].predictedRisk) throw defect("ranking order");
  // AC-014-3: Σ per station ≤ the snapshot strength
  for (const s of stations) {
    const mine = areas.filter((x) => x.psCd === s.psCd);
    if (mine.reduce((n, x) => n + x.beatOfficers, 0) > s.beatOfficers || mine.reduce((n, x) => n + x.vehicles, 0) > s.vehicles) {
      throw defect("allocation above station strength");
    }
  }
  return { modelVersionId: a.modelVersionId.toLowerCase(), areas, stations };
}

export interface PayloadInput {
  recommendationId: string;
  districtPath: string;
  shiftDate: string;
  shift: Shift;
  modelVersionId: string;
  areas: PlanArea[];
  stations: StrengthSnapshot[];
}

/** §5.6 output payload: what the signer sees in SCR-010 (immutable; the strength snapshot bounds a MODIFY). */
export function outputPayload(p: PayloadInput) {
  return {
    recommendationId: p.recommendationId,
    districtPath: p.districtPath,
    shiftDate: p.shiftDate,
    shift: p.shift,
    modelVersionId: p.modelVersionId,
    label: "synthetic",
    areas: p.areas,
    stations: p.stations.map((s) => ({ psCd: s.psCd, availableOfficers: s.beatOfficers, availableVehicles: s.vehicles, isSynthetic: s.isSynthetic })),
  };
}

export function outputExplanation(bandwidthM: number | null, topN: number) {
  return {
    method: "SHIFT_KDE_GRID",
    cellDeg: CELL_DEG,
    lookbackDays: LOOKBACK_DAYS,
    halfLifeDays: HALF_LIFE_DAYS,
    bandwidthM,
    topN,
    allocation: "D_HONDT_CAPPED",
    caps: { officers: MAX_OFFICERS_PER_CELL, vehicles: MAX_VEHICLES_PER_CELL },
  };
}

export function outputSources(modelVersionId: string, version: string) {
  return [
    { kind: "model_version", id: modelVersionId, name: "hotspot_kde", version },
    { kind: "station_strength", synthetic: true },
  ];
}
