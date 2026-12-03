// TS-NFR-PERF-02 (NFR-3; LLD FR-011 §13; lld/FR-011-tests.md TC-055; AT-FR011-11). kavach-api listens on 127.0.0.1 in this
// process; autocannon (the tool named by nfr-thresholds NFR-3) drives 100 connections split by the NFR-3 request mix —
// 40 % dashboards (all 6 levels, users spread across scopes), 20 % incidents, 15 % grid counts, 10 % heatmap, 10 % trends,
// 5 % alerts — one autocannon instance per endpoint so every endpoint has its own latency record. LOAD-PROFILE is read
// from contracts/nfr-thresholds.yaml (warm-up, measured window, ≥ 1000 requests per endpoint); the MVs are refreshed
// during the run. p95 is computed per endpoint over the measured window only; error = non-2xx or transport error.
// Data: synthetic 100k FIRs × 3 versions written straight into analytics.fir_event of the throwaway test container.
// The global per-IP rate limit is a deployment knob (RATE_LIMIT_MAX); 100 virtual users share one loopback IP here, so it
// is raised for this process only (rate limiting itself is asserted by the functional suites).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { latLngToCell, cellToParent } from "h3-js";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import autocannon from "autocannon";
import { requireDbReady } from "../helpers";
import { RANK, buildFr011App, loadReference, owner as ownerPool, workerPool } from "../fixtures/fr011";
import { REPO } from "../db-env";

const NFR = parse(readFileSync(resolve(REPO, "docs/spec/ap-kavach/contracts/nfr-thresholds.yaml"), "utf8")) as Record<string, unknown>;
function findById(node: unknown, id: string): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const x of node) {
      const f = findById(x, id);
      if (f) return f;
    }
  } else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (o.id === id) return o;
    for (const v of Object.values(o)) {
      const f = findById(v, id);
      if (f) return f;
    }
  }
  return null;
}
const NFR3 = findById(NFR, "NFR-3") as { thresholds: { p95_ms: number; error_rate_max: number } };
const PROFILE = findById(NFR, "LOAD-PROFILE") as { warm_up_minutes: number; measured_minutes: number; min_requests_per_measured_endpoint: number };
const CONNECTIONS = 100;
const FIRS = 100_000;
const VERSIONS = 3;

let db: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
let base: string;

interface Who {
  role: string;
  path: string;
  level: string;
}
let users: Who[] = [];
const cookies = new Map<string, string>();

const HEADS = ["PRP_THF", "PRP_BUR", "PRP_ROB", "BOD_MUR", "BOD_HUR", "BOD_ASL", "WOM_DOW", "WOM_HAR", "ECO_CHE", "NAR_POS"];

/** Deterministic PRNG (mulberry32) so every run loads the same synthetic data. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function loadFirs(): Promise<void> {
  const hier = JSON.parse(readFileSync(resolve(REPO, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8")) as {
    nodes: Array<{ level: string; path: string; cctns_ps_cd: string | null; latitude: number | null; longitude: number | null }>;
  };
  const stations = hier.nodes.filter((n) => n.level === "POLICE_STATION" && n.cctns_ps_cd && n.latitude !== null && n.longitude !== null);
  const r = rng(42);
  const now = Date.now();
  await db.query("DELETE FROM kavach.alert");
  await db.query("DELETE FROM analytics.fir_accused_event");
  await db.query("DELETE FROM analytics.fir_event");
  const B = 10_000;
  for (let start = 0; start < FIRS; start += B) {
    const cols: unknown[][] = Array.from({ length: 13 }, () => []);
    for (let i = start; i < Math.min(FIRS, start + B); i++) {
      const s = stations[Math.floor(r() * stations.length)];
      const u = r();
      const precision = u < 0.85 ? "OCCURRENCE" : u < 0.95 ? "STATION" : "NONE";
      const lat = precision === "NONE" ? null : (s.latitude as number) + (precision === "OCCURRENCE" ? (r() - 0.5) * 0.06 : 0);
      const lon = precision === "NONE" ? null : (s.longitude as number) + (precision === "OCCURRENCE" ? (r() - 0.5) * 0.06 : 0);
      // a quarter of the FIRs in the last 7 days (live layers), the rest over 3 years
      const reg = new Date(now - (r() < 0.25 ? r() * 7 : r() * 1095) * 86_400_000);
      const h8 = lat !== null && lon !== null ? latLngToCell(lat, lon, 8) : null;
      const arrests = r() < 0.4 ? `{${new Date(reg.getTime() + r() * 30 * 86_400_000).toISOString()}}` : "{}";
      const fr = r() < 0.5 ? new Date(reg.getTime() + r() * 200 * 86_400_000) : null;
      for (let v = 1; v <= VERSIONS; v++) {
        cols[0].push(9_000_000_000 + i);
        cols[1].push(v);
        cols[2].push(reg);
        cols[3].push(s.cctns_ps_cd);
        cols[4].push(s.path);
        cols[5].push(HEADS[Math.floor(r() * HEADS.length)]);
        cols[6].push(lon);
        cols[7].push(lat);
        cols[8].push(precision);
        cols[9].push(arrests);
        cols[10].push(v === VERSIONS ? fr : null);
        cols[11].push(h8 ? cellToParent(h8, 7) : null);
        cols[12].push(h8);
      }
    }
    await db.query(
      `INSERT INTO analytics.fir_event (fir_id, record_version, registered_at_utc, occurred_at_utc, ps_cd, node_path, crime_head_cd, geom, geo_precision,
                                        fir_status_cd, arrest_at_utc, final_report_at_utc, h3_r7, h3_r8)
       SELECT u.id, u.v, u.reg, u.reg, u.ps, u.np::ltree, u.h, CASE WHEN u.lon IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326) END, u.p,
              'UI', u.arr::timestamptz[], u.fr, u.h7, u.h8
         FROM unnest($1::bigint[], $2::int[], $3::timestamptz[], $4::text[], $5::text[], $6::text[], $7::float8[], $8::float8[], $9::text[], $10::text[],
                     $11::timestamptz[], $12::text[], $13::text[]) AS u(id, v, reg, ps, np, h, lon, lat, p, arr, fr, h7, h8)`,
      cols,
    );
  }
  // a few hundred open alerts spread over Guntur (5 % of the mix)
  await db.query(
    `WITH r AS (INSERT INTO kavach.alert_rule (name, owner_user_id, node_path, crime_heads, window_minutes, threshold)
                VALUES ('load rule', 'sp_load', 'ap.rng_guntur.dst_2814'::ltree, ARRAY['PRP']::varchar(8)[], 60, 1) RETURNING rule_id)
     INSERT INTO kavach.alert (source, rule_id, node_path, crime_head_cd, observed_count, window_from, window_to, raised_at)
     SELECT 'RULE', r.rule_id, 'ap.rng_guntur.dst_2814'::ltree, 'PRP', 3, now() - make_interval(hours => g), now() - make_interval(hours => g) + interval '60 minutes', now() - make_interval(hours => g)
       FROM r, generate_series(1, 300) g`,
  );
  await db.query("ANALYZE analytics.fir_event");
  await worker.query("SELECT analytics.refresh_kpi_views()");
  await db.query("ANALYZE analytics.mv_fir_kpi");
  await db.query("ANALYZE analytics.mv_weekly_node_counts");
}

async function mintCookies(): Promise<void> {
  for (const u of users) {
    const token = await app.kavach.session.generateToken({
      user_id: `load_${u.role}_${u.path.replace(/\./g, "_")}`,
      user_type: "PLATFORM_USER",
      roles: ["ap_officer", u.role],
      scopePaths: [u.path],
      postings: [{ path: u.path, rank: u.role.toUpperCase(), rank_level: RANK[u.role], designation: u.role }],
    });
    cookies.set(`${u.role}|${u.path}`, `kavach_session=${token}`);
  }
}

beforeAll(async () => {
  requireDbReady();
  vi.stubEnv("RATE_LIMIT_MAX", "100000000");
  db = ownerPool();
  worker = workerPool();
  await loadReference(db);
  await loadFirs();
  app = await buildFr011App();
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const nodes = (await db.query("SELECT node_path::text AS p, level FROM kavach.hierarchy_node_ref WHERE level <> 'STATEWIDE_UNIT' ORDER BY node_path")).rows as Array<{ p: string; level: string }>;
  const pick = (level: string, n: number) => nodes.filter((x) => x.level === level).filter((_, i, a) => i % Math.max(1, Math.floor(a.length / n)) === 0).slice(0, n);
  const roleOf: Record<string, string> = { STATE: "dgp", RANGE: "range_ig", COMMISSIONERATE: "cp", DISTRICT: "sp", SUB_DIVISION: "sdpo", CIRCLE: "ci", POLICE_STATION: "sho" };
  users = [
    ...pick("STATE", 1), ...pick("RANGE", 5), ...pick("COMMISSIONERATE", 2), ...pick("DISTRICT", 26), ...pick("SUB_DIVISION", 30), ...pick("CIRCLE", 30), ...pick("POLICE_STATION", 40),
  ].map((x) => ({ role: roleOf[x.level], path: x.p, level: x.level === "COMMISSIONERATE" ? "RANGE" : x.level }));
  await mintCookies();
}, 900_000);

afterAll(async () => {
  await app?.close();
  await worker?.end();
  await db?.end();
  vi.unstubAllEnvs();
});

interface Endpoint {
  name: string;
  share: number;
  path: (u: Who, r: () => number) => string;
  users?: (u: Who) => boolean;
}

const ENDPOINTS: Endpoint[] = [
  { name: "GET /api/v1/dashboards/{level}", share: 0.4, path: (u) => `/api/v1/dashboards/${u.level}?nodePath=${u.path}` },
  { name: "GET /api/v1/map/incidents", share: 0.2, path: (u) => `/api/v1/map/incidents?areaPath=${u.path}` },
  { name: "GET /api/v1/map/grid-counts", share: 0.15, path: (u, r) => `/api/v1/map/grid-counts?areaPath=${u.path}&windowDays=${r() < 0.5 ? 30 : 7}` },
  { name: "GET /api/v1/map/heatmap", share: 0.1, path: (u) => `/api/v1/map/heatmap?areaPath=${u.path}` },
  { name: "GET /api/v1/analytics/trends", share: 0.1, path: (u, r) => `/api/v1/analytics/trends?nodePath=${u.path}&crimeHead=${["PRP", "BOD", "PRP_THF"][Math.floor(r() * 3)]}` },
  { name: "GET /api/v1/alerts", share: 0.05, path: () => "/api/v1/alerts?status=OPEN&limit=50", users: (u) => u.path.startsWith("ap.rng_guntur") || u.path === "ap" },
];

const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.max(0, Math.ceil(0.95 * s.length) - 1)] : Number.POSITIVE_INFINITY;
};

describe("TS-NFR-PERF-02 dashboards / map / trends at 100 connections (NFR-3)", () => {
  it(`p95 ≤ ${NFR3?.thresholds?.p95_ms} ms and error rate ≤ ${NFR3?.thresholds?.error_rate_max} per endpoint over the measured window`, async () => {
    expect(NFR3.thresholds.p95_ms).toBe(2000);
    const warmMs = PROFILE.warm_up_minutes * 60_000;
    const measureMs = PROFILE.measured_minutes * 60_000;
    const totalS = Math.ceil((warmMs + measureMs) / 1000);
    const t0 = Date.now();
    const measuredFrom = t0 + warmMs;
    // sessions last 15 min (ADR-K9): re-mint every 5 min; the MVs refresh every minute during the run (≥ the 5-min job)
    const remint = setInterval(() => void mintCookies(), 300_000);
    const refreshes: number[] = [];
    const refresher = setInterval(() => {
      const s = Date.now();
      worker.query("SELECT analytics.refresh_kpi_views()").then(() => refreshes.push(Date.now() - s), () => refreshes.push(-1));
    }, 60_000);
    const results = await Promise.all(
      ENDPOINTS.map((ep, k) => {
        const pool = users.filter(ep.users ?? (() => true));
        const r = rng(1000 + k);
        const samples: Array<{ at: number; ms: number; ok: boolean }> = [];
        const inst = autocannon({
          url: base,
          connections: Math.round(CONNECTIONS * ep.share),
          duration: totalS,
          timeout: 10,
          requests: [
            {
              setupRequest: (req: Record<string, unknown>) => {
                const u = pool[Math.floor(r() * pool.length)];
                return { ...req, method: "GET", path: ep.path(u, r), headers: { cookie: cookies.get(`${u.role}|${u.path}`) as string, accept: "application/json" } };
              },
            },
          ],
        });
        inst.on("response", (_c: unknown, status: number, _b: number, ms: number) => samples.push({ at: Date.now(), ms, ok: status >= 200 && status < 300 }));
        inst.on("reqError", () => samples.push({ at: Date.now(), ms: 10_000, ok: false }));
        return new Promise<{ ep: Endpoint; samples: typeof samples }>((res) => inst.on("done", () => res({ ep, samples })));
      }),
    );
    clearInterval(remint);
    clearInterval(refresher);
    const report = results.map(({ ep, samples }) => {
      const m = samples.filter((s) => s.at >= measuredFrom);
      const errors = m.filter((s) => !s.ok).length;
      return { endpoint: ep.name, connections: Math.round(CONNECTIONS * ep.share), requests: m.length, p95_ms: p95(m.map((s) => s.ms)), error_rate: m.length ? errors / m.length : 1 };
    });
    console.log(`[TS-NFR-PERF-02] ${FIRS} FIRs × ${VERSIONS} versions; warm-up ${PROFILE.warm_up_minutes} min, measured ${PROFILE.measured_minutes} min; MV refreshes during run (ms): ${refreshes.join(",")}`);
    console.table(report);
    console.log(`[TS-NFR-PERF-02] RESULT ${JSON.stringify(report)}`);
    expect(refreshes.length).toBeGreaterThan(0);
    for (const r of report) {
      expect(r.requests, `${r.endpoint}: fewer than ${PROFILE.min_requests_per_measured_endpoint} requests makes the run invalid`).toBeGreaterThanOrEqual(PROFILE.min_requests_per_measured_endpoint);
      expect(r.p95_ms, `${r.endpoint} p95`).toBeLessThanOrEqual(NFR3.thresholds.p95_ms);
      expect(r.error_rate, `${r.endpoint} error rate`).toBeLessThanOrEqual(NFR3.thresholds.error_rate_max);
    }
  });
});
