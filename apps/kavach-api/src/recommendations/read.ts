// Recommendation reads (LLD FR-014 §5.3–§5.5, D-12, D-13; auth-matrix AUTH-KAV-REC-002/003, SR-RECO-SHO, A-5).
//
// Visibility:
//   - officers (dgp … sho): FULL view when district_path <@ ANY(scope); otherwise STATION view — only ISSUED plans,
//     only the areas whose station node is in scope (SR-RECO-SHO; SDPO/ACP/CI get the same rule, A-5);
//   - analyst (no officer role): own requests only (auth-matrix "analyst: own requests"), full view, district in scope.
// Effective allocation (D-12, AMB-18): for SIGNED_MODIFIED every reader gets officers/vehicles from
// usablePayload(outputId).payload.areas — never the original AI values; full-view readers additionally get
// originalBeatOfficers/originalVehicles where they differ. The same `effectiveAreas` serves FR-011 ISSUED_PLAN.
import type { Pool, PoolClient } from "pg";
import { usablePayload } from "@puda/ai-signoff";
import type { KavachPrincipal } from "../auth/principal";
import { ANALYST_ROLE } from "./constants";

export type Db = Pick<Pool | PoolClient, "query">;
export type RecoStatus = "PENDING_SIGNOFF" | "SIGNED" | "REJECTED" | "EXPIRED" | "ISSUED";

/** Derived SM-RECOMMENDATION status over r (recommendation), o (ai_output), i (recommendation_issue). */
export const STATUS_SQL = `CASE WHEN i.recommendation_id IS NOT NULL THEN 'ISSUED'
              WHEN o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED') THEN 'SIGNED'
              WHEN o.status = 'REJECTED' THEN 'REJECTED'
              WHEN o.status = 'EXPIRED' OR (o.status = 'PENDING_REVIEW' AND o.expires_at <= now()) THEN 'EXPIRED'
              ELSE 'PENDING_SIGNOFF' END`;

/**
 * D-9 live plan for a slot (PENDING_SIGNOFF, SIGNED or ISSUED). An ISSUED plan is always signed, so the output status
 * alone decides — the worker login (scheduler, §5.1a) has no SELECT on recommendation_issue.
 */
export async function livePlan(db: Db, districtPath: string, shiftDate: string, shift: string): Promise<string | null> {
  const r = await db.query(
    `SELECT r.recommendation_id FROM kavach.recommendation r JOIN ai_output o ON o.output_id = r.output_id
      WHERE r.district_path = $1::ltree AND r.shift_date = $2::date AND r.shift = $3
        AND (o.status IN ('SIGNED_CONCUR','SIGNED_MODIFIED') OR (o.status = 'PENDING_REVIEW' AND o.expires_at > now()))
      ORDER BY r.created_at DESC LIMIT 1`,
    [districtPath, shiftDate, shift],
  );
  return r.rows[0]?.recommendation_id ?? null;
}

export interface Viewer {
  username: string;
  scope: string[];
  /** analyst without an officer role: own requests only */
  analystOnly: boolean;
}

const OFFICER = new Set(["dgp", "addl_dgp", "range_ig", "range_dig", "cp", "sp", "sdpo", "acp", "ci", "sho"]);
export function viewerOf(p: KavachPrincipal, scope: string[]): Viewer {
  return { username: p.username, scope, analystOnly: p.roles.includes(ANALYST_ROLE) && !p.roles.some((r) => OFFICER.has(r)) };
}

interface RecRow {
  recommendation_id: string;
  district_path: string;
  shift_date: string;
  shift: string;
  output_id: string;
  model_version_id: string;
  expires_at: Date;
  created_at: Date;
  output_status_raw: string;
  requested_by: string;
  payload: { stations?: Array<{ psCd: string; availableOfficers: number; availableVehicles: number; isSynthetic?: boolean }> };
  issued_by: string | null;
  issued_at: Date | null;
  issue_signoff_id: string | null;
  rstatus: RecoStatus;
  full_view: boolean;
}

export interface ListFilter {
  districtPath?: string | null;
  shiftDate?: string | null;
  shift?: string | null;
  status?: string | null;
  cursor?: { t: string; i: string } | null;
  limit: number;
  recommendationId?: string | null;
}

/** §5.3 query: the visible recommendations of the viewer (page of limit + 1 rows). */
async function query(db: Db, v: Viewer, f: ListFilter): Promise<RecRow[]> {
  const r = await db.query(
    `SELECT * FROM (
       SELECT r.recommendation_id, r.district_path::text AS district_path, to_char(r.shift_date, 'YYYY-MM-DD') AS shift_date, r.shift,
              r.output_id, r.model_version_id, r.expires_at, r.created_at, o.status AS output_status_raw, o.requested_by,
              o.payload, i.issued_by, i.issued_at, i.signoff_id AS issue_signoff_id,
              ${STATUS_SQL} AS rstatus,
              (r.district_path <@ ANY ($1::ltree[])) AS full_view
         FROM kavach.recommendation r
         JOIN ai_output o ON o.output_id = r.output_id
         LEFT JOIN kavach.recommendation_issue i ON i.recommendation_id = r.recommendation_id
        WHERE CASE WHEN $9::boolean
                   THEN r.district_path <@ ANY ($1::ltree[]) AND o.requested_by = $10
                   ELSE r.district_path <@ ANY ($1::ltree[])
                     OR (i.recommendation_id IS NOT NULL AND EXISTS (
                          SELECT 1 FROM kavach.recommendation_area a JOIN kavach.station_scope ss ON ss.ps_cd = a.ps_cd
                           WHERE a.recommendation_id = r.recommendation_id AND ss.node_path <@ ANY ($1::ltree[])))
              END) q
      WHERE ($2::ltree IS NULL OR q.district_path::ltree = $2) AND ($3::date IS NULL OR q.shift_date::date = $3)
        AND ($4::text IS NULL OR q.shift = $4) AND ($5::text IS NULL OR q.rstatus = $5)
        AND ($6::timestamptz IS NULL OR (q.expires_at, q.recommendation_id) < ($6, $7::uuid))
        AND ($11::uuid IS NULL OR q.recommendation_id = $11)
      ORDER BY q.expires_at DESC, q.recommendation_id DESC LIMIT $8 + 1`,
    [
      v.scope, f.districtPath ?? null, f.shiftDate ?? null, f.shift ?? null, f.status ?? null, f.cursor?.t ?? null, f.cursor?.i ?? null,
      f.limit, v.analystOnly, v.username, f.recommendationId ?? null,
    ],
  );
  return r.rows as RecRow[];
}

interface AreaRow {
  recommendation_id: string;
  rank_no: number;
  ps_cd: string;
  cell_geom: unknown;
  predicted_risk: string | number;
  beat_officers: number;
  vehicles: number;
  reasons: unknown;
}

export interface Area {
  rankNo: number;
  psCd: string;
  cellGeom: unknown;
  predictedRisk: number;
  beatOfficers: number;
  vehicles: number;
  reasons: unknown;
  originalBeatOfficers?: number | null;
  originalVehicles?: number | null;
}

async function areasOf(db: Db, ids: string[], scope: string[], stationViewIds: Set<string>): Promise<Map<string, Area[]>> {
  const out = new Map<string, Area[]>();
  if (ids.length === 0) return out;
  const r = await db.query(
    `SELECT a.recommendation_id, a.rank_no, a.ps_cd, ST_AsGeoJSON(a.cell_geom, 6)::json AS cell_geom, a.predicted_risk,
            a.beat_officers, a.vehicles, a.reasons
       FROM kavach.recommendation_area a
      WHERE a.recommendation_id = ANY ($1::uuid[])
        AND (NOT (a.recommendation_id = ANY ($2::uuid[]))
             OR EXISTS (SELECT 1 FROM kavach.station_scope ss WHERE ss.ps_cd = a.ps_cd AND ss.node_path <@ ANY ($3::ltree[])))
      ORDER BY a.recommendation_id, a.rank_no`,
    [ids, [...stationViewIds], scope],
  );
  for (const x of r.rows as AreaRow[]) {
    const list = out.get(x.recommendation_id) ?? [];
    list.push({
      rankNo: x.rank_no,
      psCd: x.ps_cd,
      cellGeom: x.cell_geom,
      predictedRisk: Number(x.predicted_risk),
      beatOfficers: x.beat_officers,
      vehicles: x.vehicles,
      reasons: x.reasons,
    });
    out.set(x.recommendation_id, list);
  }
  return out;
}

/**
 * D-12: the effective allocation. SIGNED_MODIFIED → officers/vehicles from the signed modified payload (usablePayload,
 * the only downstream read of a gated output); `withOriginal` adds the AI values where they differ (full view only).
 */
export async function effectiveAreas(client: PoolClient, outputId: string, outputStatus: string, areas: Area[], withOriginal: boolean): Promise<Area[]> {
  if (outputStatus !== "SIGNED_MODIFIED") {
    return areas.map((a) => (withOriginal ? { ...a, originalBeatOfficers: null, originalVehicles: null } : a));
  }
  const up = (await usablePayload(client, outputId)).payload as { areas?: Array<{ rankNo?: unknown; beatOfficers?: unknown; vehicles?: unknown }> };
  const byRank = new Map((up.areas ?? []).map((m) => [Number(m.rankNo), m]));
  return areas.map((a) => {
    const m = byRank.get(a.rankNo);
    const officers = typeof m?.beatOfficers === "number" ? m.beatOfficers : a.beatOfficers;
    const vehicles = typeof m?.vehicles === "number" ? m.vehicles : a.vehicles;
    const eff: Area = { ...a, beatOfficers: officers, vehicles };
    if (withOriginal) {
      eff.originalBeatOfficers = officers !== a.beatOfficers ? a.beatOfficers : null;
      eff.originalVehicles = vehicles !== a.vehicles ? a.vehicles : null;
    }
    return eff;
  });
}

interface SignoffRow {
  signoff_id: string;
  output_id: string;
  signer_user_id: string;
  signer_rank: string;
  signer_rank_level: number;
  signer_designation: string;
  signer_node_path: string;
  decision: string;
  modified_payload: unknown;
  basis: string;
  signed_at: Date;
}

async function signoffsOf(db: Db, outputIds: string[]): Promise<Map<string, SignoffRow>> {
  const out = new Map<string, SignoffRow>();
  if (outputIds.length === 0) return out;
  const r = await db.query(
    `SELECT signoff_id, output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path::text AS signer_node_path,
            decision, modified_payload, basis, signed_at
       FROM ai_signoff WHERE output_id = ANY ($1::uuid[])`,
    [outputIds],
  );
  for (const x of r.rows as SignoffRow[]) out.set(x.output_id, x);
  return out;
}

function effOutputStatus(row: RecRow): string {
  return row.output_status_raw === "PENDING_REVIEW" && row.expires_at.getTime() <= Date.now() ? "EXPIRED" : row.output_status_raw;
}

/** Rows → `Recommendation` bodies (§5.5). */
async function toRecommendations(pool: Pool, rows: RecRow[], scope: string[]) {
  const stationView = new Set(rows.filter((x) => !x.full_view).map((x) => x.recommendation_id));
  const areas = await areasOf(pool, rows.map((x) => x.recommendation_id), scope, stationView);
  const signoffs = await signoffsOf(pool, rows.map((x) => x.output_id));
  const client = await pool.connect();
  try {
    const out = [];
    for (const row of rows) {
      const full = row.full_view;
      const eff = await effectiveAreas(client, row.output_id, row.output_status_raw, areas.get(row.recommendation_id) ?? [], full);
      const snapshot = new Map((row.payload?.stations ?? []).map((s) => [s.psCd, s]));
      const psList = [...new Set(eff.map((a) => a.psCd))].sort();
      const stations = psList.map((ps) => {
        const s = snapshot.get(ps);
        const mine = eff.filter((a) => a.psCd === ps);
        return {
          psCd: ps,
          availableOfficers: Number(s?.availableOfficers ?? 0),
          availableVehicles: Number(s?.availableVehicles ?? 0),
          allocatedOfficers: mine.reduce((n, a) => n + a.beatOfficers, 0),
          allocatedVehicles: mine.reduce((n, a) => n + a.vehicles, 0),
          isSynthetic: s?.isSynthetic ?? true,
        };
      });
      const so = signoffs.get(row.output_id);
      out.push({
        recommendationId: row.recommendation_id,
        districtPath: row.district_path,
        shiftDate: row.shift_date,
        shift: row.shift,
        outputId: row.output_id,
        outputStatus: effOutputStatus(row),
        status: row.rstatus,
        expiresAt: row.expires_at.toISOString(),
        requestedBy: row.requested_by,
        areas: eff,
        stations,
        signoff: so
          ? {
              signoffId: so.signoff_id,
              outputId: so.output_id,
              signerUserId: so.signer_user_id,
              signerRank: so.signer_rank,
              signerRankLevel: Number(so.signer_rank_level),
              signerDesignation: so.signer_designation,
              signerNodePath: so.signer_node_path,
              decision: so.decision,
              // the modified payload lists every station's areas: full view only (station view sees its own areas)
              modifiedPayload: full ? so.modified_payload ?? null : null,
              basis: so.basis,
              signedAt: so.signed_at instanceof Date ? so.signed_at.toISOString() : so.signed_at,
            }
          : null,
        issue: row.issued_at ? { issuedBy: row.issued_by, issuedAt: row.issued_at.toISOString(), signoffId: row.issue_signoff_id } : null,
        provenance: { datasetProvenance: "synthetic" as const, modelVersionId: row.model_version_id, computedAt: row.created_at.toISOString(), stale: false },
      });
    }
    return out;
  } finally {
    client.release();
  }
}

export async function listRecommendations(pool: Pool, v: Viewer, f: ListFilter) {
  const rows = await query(pool, v, f);
  const page = rows.slice(0, f.limit);
  const last = page[page.length - 1];
  return {
    items: await toRecommendations(pool, page, v.scope),
    next: rows.length > f.limit && last ? { t: last.expires_at.toISOString(), i: last.recommendation_id } : null,
  };
}

/** §5.4: one recommendation, or null (not visible; station view of a non-ISSUED plan). */
export async function getRecommendation(pool: Pool, v: Viewer, recommendationId: string) {
  const rows = await query(pool, v, { recommendationId, limit: 1 });
  const row = rows[0];
  if (!row) return null;
  if (!row.full_view && row.rstatus !== "ISSUED") return null;
  return (await toRecommendations(pool, [row], v.scope))[0];
}
