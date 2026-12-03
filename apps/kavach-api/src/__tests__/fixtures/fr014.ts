// FR-014 fixtures (lld/FR-014-tests.md "Fixtures"): an APPROVED hotspot_kde version (born CANDIDATE, moved to APPROVED by
// the owner in place of the FR-013 harness), canned AN-005 answers for the stub analytics, direct-DB plans for the
// state-machine cases (subject_ref, strength snapshot and expiry exactly as the create path writes them), sign-off through
// signOffAndApply (the single write path, P11), the synthetic station-strength master, unique far-future slots, and the
// SQL invariants of the test spec. Throwaway test DB only (TH-DB-READY); synthetic data.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";
import { raiseOutput, signOffAndApply } from "@puda/ai-signoff";
import type { PostingClaim } from "@policing-platform/authz";
import { addDays, istMidnight } from "../../geo/time";
import { KAVACH_MODIFY_VALIDATORS } from "../../signoff/modify-validators";
import { KAVACH_REGISTRY } from "../../signoff/registry";
import { loadStationStrength } from "../../../scripts/load-station-strength";
import { REPO } from "../db-env";
import { BASIS } from "../helpers/signoff";
import { GNT, GNT1, KRS, PS1_CD, PS17_CD, PS9_CD, RANGE } from "./fr011";

export { GNT, GNT1, KRS, PS1_CD, PS17_CD, PS9_CD, RANGE };
export const HIER = readFileSync(resolve(REPO, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8");
export const SCHEDULER = "system:kavach:patrol-scheduler";

export async function approvedKde(db: pg.Pool, params: object = { bandwidth_m: 500 }): Promise<{ id: string; version: string }> {
  const r = await db.query(
    `INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params)
     VALUES ('hotspot_kde', 'p18-' || gen_random_uuid(), 'CLUSTERING', 'CANDIDATE', repeat('c', 64), $1::jsonb) RETURNING model_version_id::text AS id, version`,
    [JSON.stringify(params)],
  );
  await db.query("UPDATE kavach.model_version SET status = 'APPROVED' WHERE model_version_id = $1", [r.rows[0].id]);
  return { id: r.rows[0].id, version: r.rows[0].version };
}

export async function loadStrength(db: pg.Pool): Promise<void> {
  await loadStationStrength(db, HIER);
}

/** a 0.01° cell ring (lon, lat) inside Guntur */
export function ring(k: number): number[][][] {
  const i = 1620 + Math.floor(k / 10);
  const j = 8030 + (k % 10);
  const x0 = j / 100, x1 = (j + 1) / 100, y0 = i / 100, y1 = (i + 1) / 100;
  return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
}

export interface CannedArea {
  ps: string;
  officers: number;
  vehicles: number;
  risk?: number;
  reasons?: object[];
}

/** AN-005 answer: areas in rank order with descending risk; strengths per station (`null` → NO_STRENGTH_DATA). */
export function an005(modelVersionId: string, areas: CannedArea[], strength: Record<string, [number, number] | null>) {
  return {
    modelVersionId,
    areas: areas.map((a, k) => ({
      rankNo: k + 1,
      psCd: a.ps,
      cellGeom: { type: "Polygon", coordinates: ring(k) },
      predictedRisk: a.risk ?? Math.round((1 - k * 0.07) * 1e5) / 1e5,
      beatOfficers: a.officers,
      vehicles: a.vehicles,
      reasons: a.reasons ?? [
        { code: "RECENT_FIRS", count: 6 - Math.min(k, 5), lookbackDays: 56, shift: "EVENING" },
        { code: "TOP_CRIME_HEADS", heads: [{ code: "PRP_THF", count: 3 }] },
        { code: "SHIFT_SHARE", share: 0.6 },
        strength[a.ps]
          ? { code: "STATION_STRENGTH", psCd: a.ps, availableOfficers: strength[a.ps]![0], availableVehicles: strength[a.ps]![1] }
          : { code: "NO_STRENGTH_DATA", psCd: a.ps },
      ],
    })),
    stations: Object.entries(strength)
      .filter(([, v]) => v !== null)
      .map(([ps, v]) => ({ psCd: ps, beatOfficers: v![0], vehicles: v![1], isSynthetic: true })),
  };
}

/** ten areas: PS1 ×4, PS9 ×3, PS17 ×3 within strengths PS1 8/2, PS9 6/1, PS17 6/2 */
export function tenAreas(): { areas: CannedArea[]; strength: Record<string, [number, number]> } {
  return {
    areas: [
      { ps: PS1_CD, officers: 3, vehicles: 1 }, { ps: PS9_CD, officers: 3, vehicles: 1 }, { ps: PS1_CD, officers: 2, vehicles: 1 },
      { ps: PS17_CD, officers: 2, vehicles: 1 }, { ps: PS1_CD, officers: 2, vehicles: 0 }, { ps: PS9_CD, officers: 2, vehicles: 0 },
      { ps: PS17_CD, officers: 2, vehicles: 1 }, { ps: PS1_CD, officers: 1, vehicles: 0 }, { ps: PS9_CD, officers: 1, vehicles: 0 },
      { ps: PS17_CD, officers: 2, vehicles: 0 },
    ],
    strength: { [PS1_CD]: [8, 2], [PS9_CD]: [6, 1], [PS17_CD]: [6, 2] },
  };
}

// ── unique far-future slots: every test plans on its own date (no live-plan conflict between cases) ──
// Test files run one after another on the same database but each imports this module afresh, so a file reserves its
// dates after the latest far-future plan already stored (reserveDates in beforeAll).
let baseDate = "2031-01-01";
let dayCounter = 0;
export async function reserveDates(db: pg.Pool): Promise<void> {
  const r = await db.query("SELECT to_char(coalesce(max(shift_date), DATE '2031-01-01'), 'YYYY-MM-DD') AS d FROM kavach.recommendation WHERE shift_date >= DATE '2031-01-01'");
  baseDate = addDays(r.rows[0].d, 10);
  dayCounter = 0;
}
export function freshDate(): string {
  return addDays(baseDate, dayCounter++ * 2);
}
/** UTC instant of `hh:mm` IST on `date` */
export function atIst(date: string, hh: number, mm = 0): Date {
  return new Date(istMidnight(date).getTime() + (hh * 60 + mm) * 60_000);
}

export interface DirectPlan {
  recommendationId: string;
  outputId: string;
}

/** A plan written the way createPlan writes it (owner login; guards active), for the DB-level cases. */
export async function directPlan(
  db: pg.Pool,
  o: { district?: string; shiftDate?: string; shift?: "MORNING" | "EVENING" | "NIGHT"; expiresAt: Date; modelVersionId: string; requestedBy?: string; areas?: CannedArea[]; strength?: Record<string, [number, number]> },
): Promise<DirectPlan> {
  const district = o.district ?? GNT;
  const areas = o.areas ?? [{ ps: PS1_CD, officers: 3, vehicles: 1 }, { ps: PS9_CD, officers: 2, vehicles: 1 }];
  const strength = o.strength ?? { [PS1_CD]: [8, 2], [PS9_CD]: [6, 1] };
  const body = an005(o.modelVersionId, areas, strength);
  const recommendationId = randomUUID();
  const shiftDate = o.shiftDate ?? freshDate();
  o = { ...o, shiftDate };
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const { outputId } = await raiseOutput(c, {
      app: "kavach",
      outputType: "PATROL_RECOMMENDATION",
      subjectRef: `recommendation:${recommendationId}`,
      nodePath: district,
      payload: {
        recommendationId, districtPath: district, shiftDate: o.shiftDate ?? freshDate(), shift: o.shift ?? "EVENING", modelVersionId: o.modelVersionId, label: "synthetic",
        areas: body.areas,
        stations: body.stations.map((s) => ({ psCd: s.psCd, availableOfficers: s.beatOfficers, availableVehicles: s.vehicles, isSynthetic: true })),
      },
      modelRef: "hotspot_kde@fixture",
      requestedBy: o.requestedBy ?? "an_fixture",
      expiresAt: o.expiresAt,
    });
    await c.query(
      "INSERT INTO kavach.recommendation (recommendation_id, district_path, shift_date, shift, model_version_id, output_id, expires_at) VALUES ($1, $2::ltree, $3::date, $4, $5, $6, $7)",
      [recommendationId, district, o.shiftDate ?? freshDate(), o.shift ?? "EVENING", o.modelVersionId, outputId, o.expiresAt],
    );
    for (const a of body.areas) {
      await c.query(
        `INSERT INTO kavach.recommendation_area (recommendation_id, rank_no, ps_cd, cell_geom, predicted_risk, beat_officers, vehicles, reasons)
         VALUES ($1, $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326), $5, $6, $7, $8::jsonb)`,
        [recommendationId, a.rankNo, a.psCd, JSON.stringify(a.cellGeom), a.predictedRisk, a.beatOfficers, a.vehicles, JSON.stringify(a.reasons)],
      );
    }
    await c.query("COMMIT");
    return { recommendationId, outputId };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export const SP_POSTING: PostingClaim = { path: GNT, rank: "SP", rank_level: 4, designation: "SP Guntur" };

/** sign-off through signOffAndApply (P11 single write path) as the owner pool; returns the signoff id */
export async function sign(
  db: pg.Pool,
  outputId: string,
  decision: "CONCUR" | "MODIFY" | "REJECT" = "CONCUR",
  modifiedPayload?: object,
  who: { username: string; posting: PostingClaim } = { username: "sp_gnt", posting: SP_POSTING },
): Promise<string> {
  const c = await db.connect();
  try {
    const principal = { username: who.username, source: "session" as const, scopePaths: [who.posting.path], postings: [who.posting], roles: ["sp"] };
    const res = await signOffAndApply(
      c,
      KAVACH_REGISTRY,
      { outputId, principal, decision, basis: BASIS, requestId: `p18-${randomUUID()}`, ...(modifiedPayload ? { modifiedPayload } : {}) },
      { modifyValidators: { ...KAVACH_MODIFY_VALIDATORS } },
    );
    return (res as unknown as { signoff: { signoffId: string } }).signoff.signoffId;
  } finally {
    c.release();
  }
}

/** lld/FR-014-tests.md "SQL invariants (0 rows after every INT/DB test)" */
export const FR014_INVARIANTS: Record<string, string> = {
  "recommendation bound to its own patrol output, equal expiry, district inside the output node": `SELECT r.recommendation_id FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
     WHERE o.output_type <> 'PATROL_RECOMMENDATION' OR r.expires_at <> o.expires_at OR NOT (r.district_path <@ o.node_path)
        OR o.subject_ref IS DISTINCT FROM 'recommendation:' || r.recommendation_id`,
  "issues only for usable outputs with the output's own sign-off before expiry": `SELECT i.recommendation_id FROM kavach.recommendation_issue i JOIN kavach.recommendation r USING (recommendation_id)
     JOIN ai_signoff s ON s.signoff_id = i.signoff_id
     WHERE i.output_id <> r.output_id OR s.output_id <> r.output_id OR s.decision = 'REJECT' OR i.issued_at >= r.expires_at`,
  "original allocation within the snapshot strength": `SELECT a.recommendation_id, a.ps_cd FROM kavach.recommendation_area a JOIN kavach.recommendation r USING (recommendation_id)
     JOIN ai_output o ON o.output_id = r.output_id
     CROSS JOIN LATERAL jsonb_to_recordset(o.payload -> 'stations') AS st("psCd" text, "availableOfficers" int, "availableVehicles" int)
     WHERE st."psCd" = a.ps_cd
     GROUP BY a.recommendation_id, a.ps_cd, st."availableOfficers", st."availableVehicles"
     HAVING sum(a.beat_officers) > st."availableOfficers" OR sum(a.vehicles) > st."availableVehicles"`,
  "areas at the district's stations; risk in [0,1]; counts non-negative": `SELECT a.recommendation_id FROM kavach.recommendation_area a JOIN kavach.recommendation r USING (recommendation_id)
     LEFT JOIN kavach.station_scope ss ON ss.ps_cd = a.ps_cd
     WHERE ss.ps_cd IS NULL OR ss.district_path <> r.district_path OR a.predicted_risk < 0 OR a.predicted_risk > 1
        OR a.beat_officers < 0 OR a.vehicles < 0`,
  "at most one live plan per district × date × shift": `SELECT r.district_path, r.shift_date, r.shift FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
     LEFT JOIN kavach.recommendation_issue i USING (recommendation_id)
     WHERE i.recommendation_id IS NOT NULL OR o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED')
        OR (o.status = 'PENDING_REVIEW' AND o.expires_at > now())
     GROUP BY 1, 2, 3 HAVING count(*) > 1`,
};

export async function fr014Violations(db: pg.Pool): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, sql] of Object.entries(FR014_INVARIANTS)) {
    const n = (await db.query(sql)).rowCount ?? 0;
    if (n) out[name] = n;
  }
  return out;
}

export { GNT1 as GUNTUR_SUBDIV };
