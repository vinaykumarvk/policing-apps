// FR-011 fixtures (lld/FR-011-tests.md "Fixtures"): insertFirEvent writes analytics.fir_event directly (H3 cells with
// h3-js) where Kafka is not under test; refreshKpi() = analytics.refresh_kpi_views(); hierarchy_node_ref + station_scope
// loaded from the FR-002 hierarchy file; synthetic boundary boxes (is_synthetic, licence CC0-1.0, test fixture only);
// officer sessions minted on the app's own session service. Throwaway test DB only (TH-DB-READY); synthetic data.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { cellToParent, latLngToCell } from "h3-js";
import pg from "pg";
import { vi } from "vitest";
import type { PostingClaim } from "@policing-platform/authz";
import { buildKavachApp, type KavachAppOverrides } from "../../app";
import { loadHierarchyRef } from "../../geo/area";
import type { CrimeHead } from "../../geo/crime-heads";
import { loadStationScope } from "../../../scripts/load-station-scope";
import { REPO } from "../db-env";
import { accessCookie, testConfig, testDb, testJwks, type TokenUser } from "../helpers";

export const GNT = "ap.rng_guntur.dst_2814";
export const GNT1 = `${GNT}.sdv_281401`;
export const GNT2 = `${GNT}.sdv_281402`;
export const CI_GNT1A = `${GNT1}.cir_28140101`;
export const PS1 = `${CI_GNT1A}.ps_28140001`;
export const PS1_CD = "28140001";
export const PS17 = `${CI_GNT1A}.ps_28140017`;
export const PS17_CD = "28140017";
/** a station outside GNT1, same district (sho_ps9 of the test spec) */
export const PS9 = `${GNT2}.cir_28140201.ps_28140002`;
export const PS9_CD = "28140002";
export const RANGE = "ap.rng_guntur";
export const KRS = "ap.rng_eluru.dst_2812";
export const KRS_PS = `${KRS}.sdv_281201.cir_28120101.ps_28120001`;
export const KRS_PS_CD = "28120001";

/** Synthetic boundary boxes (lon0, lat0, lon1, lat1) — test fixtures only, not a depiction of real boundaries. */
export const BOX = {
  GNT: [80.0, 15.9, 80.8, 16.6],
  GNT1: [80.2, 16.1, 80.4, 16.3],
  KRS: [80.9, 16.0, 81.5, 16.6],
} as const;

// crime-head master rows (code, en, te, parent) — built through a helper: these are crime-head codes, not error codes
const head = (code: string, nameEn: string, nameTe: string, parentCode: string | null): CrimeHead => ({ code, nameEn, nameTe, parentCode });
export const CRIME_HEADS: CrimeHead[] = [
  head("BOD", "Offences against body", "శరీరానికి వ్యతిరేక నేరాలు", null),
  head("BOD_MUR", "Murder", "హత్య", "BOD"),
  head("PRP", "Property offences", "ఆస్తి నేరాలు", null),
  head("PRP_THF", "Theft", "దొంగతనం", "PRP"),
  head("PRP_BUR", "Burglary", "ఇళ్లలో దొంగతనం", "PRP"),
];

export const RANK: Record<string, PostingClaim["rank_level"]> = { dgp: 7, addl_dgp: 6, range_ig: 5, range_dig: 5, cp: 4, sp: 4, sdpo: 3, acp: 3, ci: 2, sho: 1 };

export function owner(): pg.Pool {
  return new pg.Pool({ connectionString: testDb().migratorUrl, max: 4 });
}
export function workerPool(): pg.Pool {
  return new pg.Pool({ connectionString: testDb().workerUrl, max: 4 });
}
export function apiPool(): pg.Pool {
  return new pg.Pool({ connectionString: testDb().apiUrl, max: 4 });
}

const HIER = readFileSync(resolve(REPO, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8");

/** Hierarchy reference, station scope and synthetic boundaries (idempotent). */
export async function loadReference(db: pg.Pool): Promise<void> {
  await loadHierarchyRef(db, HIER);
  await loadStationScope(db, HIER);
  for (const [path, b] of [[GNT, BOX.GNT], [GNT1, BOX.GNT1], [KRS, BOX.KRS]] as const) {
    await db.query(
      `INSERT INTO analytics.area_boundary (node_path, level, name_en, name_te, geom, source, licence, is_synthetic)
       VALUES ($1::ltree, $2, 'fixture', 'fixture', ST_Multi(ST_MakeEnvelope($3, $4, $5, $6, 4326)), 'FR-011 test fixture (synthetic box)', 'CC0-1.0', true)
       ON CONFLICT (node_path) DO UPDATE SET geom = EXCLUDED.geom`,
      [path, path === GNT1 ? "SUB_DIVISION" : "DISTRICT", b[0], b[1], b[2], b[3]],
    );
  }
}

/** Clears the FR-011 working tables of the throwaway test DB (never audit_event, which is append-only). */
export async function resetFr011(db: pg.Pool): Promise<void> {
  await db.query("DELETE FROM kavach.alert");
  await db.query("DELETE FROM kavach.alert_rule");
  await db.query("DELETE FROM analytics.hotspot_result");
  await db.query("DELETE FROM analytics.anomaly_result");
  await db.query("DELETE FROM analytics.forecast_result");
  await db.query("DELETE FROM analytics.trend_component");
  await db.query("DELETE FROM analytics.fir_accused_event");
  await db.query("DELETE FROM analytics.fir_event");
  await db.query("UPDATE kavach.model_version SET status = 'RETIRED' WHERE model_name IN ('anomaly_iforest','forecast_sarima','hotspot_dbscan','hotspot_kmeans','hotspot_kde') AND status = 'APPROVED'").catch(() => undefined);
  await refreshKpi(db);
}

export async function refreshKpi(db: pg.Pool): Promise<void> {
  await db.query("SELECT analytics.refresh_kpi_views()");
}

let firSeq = 9_000_000 + Math.floor(Math.random() * 100_000) * 10;
export function nextFirId(): number {
  firSeq += 1;
  return firSeq;
}

export interface FirInput {
  firId?: number;
  version?: number;
  registeredAt: Date;
  node?: string;
  psCd?: string;
  head?: string;
  lon?: number | null;
  lat?: number | null;
  precision?: "OCCURRENCE" | "STATION" | "NONE";
  status?: string;
  finalReportAt?: Date | null;
  arrests?: Date[];
}

export async function insertFirEvent(db: Pick<pg.Pool, "query">, f: FirInput): Promise<number> {
  const firId = f.firId ?? nextFirId();
  const precision = f.precision ?? "OCCURRENCE";
  const lon = precision === "NONE" ? null : f.lon ?? 80.31;
  const lat = precision === "NONE" ? null : f.lat ?? 16.19;
  const h8 = lat !== null && lon !== null ? latLngToCell(lat, lon, 8) : null;
  await db.query(
    `INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd, node_path, crime_head_cd, geom, geo_precision,
                                      fir_status_cd, final_report_at_utc, arrest_at_utc, h3_r7, h3_r8)
     VALUES ($1, $2, $3, $3, $4, $5::ltree, $6, CASE WHEN $7::float8 IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($7::float8, $8::float8), 4326) END, $9,
             $10, $11, $12::timestamptz[], $13, $14)`,
    [firId, f.version ?? 1, f.registeredAt, f.psCd ?? PS1_CD, f.node ?? PS1, f.head ?? "PRP_THF", lon, lat, precision, f.status ?? "UI", f.finalReportAt ?? null, f.arrests ?? [], h8 ? cellToParent(h8, 7) : null, h8],
  );
  return firId;
}

export async function newModelVersion(db: pg.Pool, modelName: string, status = "APPROVED"): Promise<string> {
  const type = modelName.startsWith("hotspot") ? "CLUSTERING" : modelName.startsWith("forecast") ? "FORECAST" : "ANOMALY";
  const r = await db.query(
    `INSERT INTO kavach.model_version (model_name, version, model_type, status, training_data_sha256, params)
     VALUES ($1, 'p16-' || gen_random_uuid(), $2, $3, repeat('b', 64), '{}'::jsonb) RETURNING model_version_id::text AS id`,
    [modelName, type, status],
  );
  // AM-013-1 (P17): a version is born CANDIDATE (insert trigger); the owner moves it to the requested status in place of
  // the FR-013 harness (test setup only), so APPROVED fixtures really serve
  if (status !== "CANDIDATE") await db.query("UPDATE kavach.model_version SET status = $2 WHERE model_version_id = $1", [r.rows[0].id, status]);
  return r.rows[0].id;
}

export const fakeCrimeHeads = { down: false };
export const crimeHeadSource = async (): Promise<CrimeHead[]> => {
  if (fakeCrimeHeads.down) throw new Error("cctns down");
  return CRIME_HEADS;
};

// Platform access tokens live 300 s and are checked against the app clock; several suites drive that clock (fake far-
// future slots, TTL jumps). Each app's clock is recorded here, and `as()` re-mints a fixture cookie at the app's current
// time from the claims it was issued with, as the UI's silent refresh would (D-P1-3).
const appClocks = new WeakMap<FastifyInstance, () => Date>();
const cookieClaims = new Map<string, TokenUser>();
const clockOf = (app: FastifyInstance) => appClocks.get(app) ?? (() => new Date());

/** A pp_at_kavach cookie for `user` minted at the app's clock; `as()` refreshes it on every call. */
export async function tokenCookie(app: FastifyInstance, user: TokenUser): Promise<string> {
  const cookie = await accessCookie(user, clockOf(app)());
  cookieClaims.set(cookie, user);
  return cookie;
}

export async function buildFr011App(over: KavachAppOverrides["fr011"] = {}, extra: Partial<KavachAppOverrides> = {}): Promise<FastifyInstance> {
  vi.stubEnv("RATE_LIMIT_MAX", "1000000");
  vi.stubEnv("RATE_LIMIT_MUTATION_MAX", "1000000"); // functional suite: the 30/min mutation limit (1ddc2e4) is proven in api-core
  const app = await buildKavachApp(testConfig(), {
    logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
    jwks: await testJwks(),
    ...extra,
    fr011: { analytics: null, crimeHeadSource, consumerLag: null, ...over },
  });
  await app.ready();
  appClocks.set(app, extra.now ?? (() => new Date()));
  return app;
}

export interface Officer {
  username: string;
  roles: string[];
  postings: PostingClaim[];
  cookie: string;
}

/** A platform access-token cookie for an officer posted at `path` with role `role` (scope = posting paths). */
export async function officer(app: FastifyInstance, role: string, path: string, username = `${role}_${randomBytes(3).toString("hex")}`): Promise<Officer> {
  const postings: PostingClaim[] = RANK[role]
    ? [{ path, rank: role.toUpperCase(), rank_level: RANK[role], designation: `${role.toUpperCase()} ${path}` }]
    : [{ path, rank: null, rank_level: null, designation: null }];
  const roles = [role === "analyst" ? "ap_analyst" : "ap_officer", role];
  const cookie = await tokenCookie(app, {
    user_id: username,
    user_type: "PLATFORM_USER",
    roles,
    scopePaths: role === "platform_administrator" ? [] : [path],
    postings: role === "platform_administrator" ? [] : postings,
  });
  return { username, roles, postings, cookie };
}

let ipSeq = 1;
export async function as(app: FastifyInstance, who: Officer | null, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) {
  // a fresh client address per call: the createApp mutation limit (30/min/IP) is asserted elsewhere, not by these suites
  const remoteAddress = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;
  const claims = who ? cookieClaims.get(who.cookie) : undefined;
  const cookie = who ? (claims ? await accessCookie(claims, clockOf(app)()) : who.cookie) : undefined;
  return app.inject({ method, url, remoteAddress, headers: cookie ? { cookie } : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

/** Audit rows are written by the onResponse hook, which may finish after inject() resolves: poll for the row. */
export async function auditRow(db: pg.Pool, sql: string, params: unknown[] = []): Promise<Record<string, unknown> | undefined> {
  for (let i = 0; i < 40; i++) {
    const r = await db.query(sql, params);
    if (r.rows[0]) return r.rows[0];
    await new Promise((res) => setTimeout(res, 50));
  }
  return undefined;
}

export const HOUR = 3_600_000;
export const DAY = 86_400_000;
