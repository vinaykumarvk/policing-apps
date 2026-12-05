// AM-P07-NL (AP KAVACH P13): the forensic NL query (POST /api/v1/query) is hierarchy-scoped in FR-008 path mode.
// `npm run test:forensic -- nl-query-scope`
//
// Sessions are real platform-SSO exchanges (per-run Ed25519 key, only the public JWK reaches the app), as in
// packages/api-core/src/__tests__/fr008-scope-suite.ts. Fixture units: two Guntur stations (in SP Guntur's scope), one
// Krishna station and one unmapped unit (out of scope; unmapped = `ap`, D-9). Each unit gets a case with evidence, a
// finding, an artifact and a report, all carrying the run marker; everything is removed in afterAll. The forensic NL
// query has no LLM path (regex patterns only), so no provider is involved.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

const SSO = "/api/v1/auth/platform-sso";
const UNITS = {
  GNT1: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001",
  GNT2: "ap.rng_guntur.dst_2814.sdv_281402.cir_28140201.ps_28140002",
  KRS: "ap.rng_eluru.dst_2812.sdv_281201.cir_28120101.ps_28120001",
  UNMAPPED: null,
} as const;
type K = keyof typeof UNITS;
const KEYS = Object.keys(UNITS) as K[];
const OUT_SCOPE: K[] = ["KRS", "UNMAPPED"];
const SP_GNT = ["ap.rng_guntur.dst_2814"];
const DGP = ["ap"];

const run = `nlq${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const label = (k: K, what: string) => `${run} ${k} ${what}`;

let app: FastifyInstance;
let keys: TestKeyPair;
const unit: Partial<Record<K, string>> = {};
type Row = { kase: string; evidence: string; finding: string; artifact: string; report: string };
const ids: Partial<Record<K, Row>> = {};

async function session(paths: string[], tenant = "ap-police"): Promise<string> {
  const token = await signLaunch(launchClaims({ a: "forensic", u: "admin", t: tenant, j: paths, postings: [] }), {
    key: keys.privateKey,
    kid: keys.kid,
  });
  const res = await app.inject({ method: "POST", url: SSO, payload: { token } });
  expect(res.statusCode, res.body).toBe(200);
  // AM-P05-M2 (P12): the session JWT travels only in the HttpOnly cookie (no token in the JSON body).
  const cookie = String(res.headers["set-cookie"] ?? "").split(";")[0];
  const eq = cookie.indexOf("=");
  expect(eq, "platform-sso set no session cookie").toBeGreaterThan(0);
  return decodeURIComponent(cookie.slice(eq + 1));
}

async function ask(token: string, question: string) {
  const res = await app.inject({ method: "POST", url: "/api/v1/query", headers: { authorization: `Bearer ${token}` }, payload: { question } });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

/** The result rows (data + citations), never the summary. */
const resultText = (body: Record<string, unknown>) => JSON.stringify({ data: body.data, citations: body.citations });

function assertNoLeak(question: string, body: Record<string, unknown>): void {
  const text = resultText(body);
  for (const k of OUT_SCOPE) {
    for (const id of Object.values(ids[k]!)) expect(text, `${question}: out-of-scope ${k} id ${id}`).not.toContain(id);
    expect(text, `${question}: out-of-scope ${k} label`).not.toContain(`${run} ${k}`);
  }
}

/**
 * The API's count must equal the SQL ground truth taken around the request. Other test files insert rows in parallel,
 * so the truth is read just before and just after; when nothing changes in between this is an exact match
 * (AM-FLAKY-COUNTS — the scope assertions themselves are unchanged).
 */
async function expectCountMatchesGround(question: string, count: number, lo: number, hi: number): Promise<void> {
  expect(count, `${question}: ${count} not within ground truth [${lo}, ${hi}]`).toBeGreaterThanOrEqual(Math.min(lo, hi));
  expect(count, `${question}: ${count} not within ground truth [${lo}, ${hi}]`).toBeLessThanOrEqual(Math.max(lo, hi));
}

/** Independent SQL ground truth (LEFT JOINs, not the route's scalar sub-selects). */
async function groundCount(table: string, paths: string[]): Promise<number> {
  const unitJoin =
    table === "forensic_case" || table === "evidence_source"
      ? `LEFT JOIN organization_unit ou ON ou.unit_id = t.unit_id`
      : `JOIN forensic_case c ON c.case_id = t.case_id LEFT JOIN organization_unit ou ON ou.unit_id = c.unit_id`;
  const res = await query(`SELECT COUNT(*)::int AS n FROM ${table} t ${unitJoin} WHERE COALESCE(ou.hierarchy_path, 'ap'::ltree) <@ ANY($1::ltree[])`, [paths]);
  return res.rows[0].n as number;
}

beforeAll(async () => {
  if (!DB_READY) return;
  keys = await generateTestKeyPair();
  vi.stubEnv("PLATFORM_TOKEN_PUBLIC_KEYS", publicKeysJson(keys));
  process.env.VITEST = "true";
  process.env.RATE_LIMIT_MAX = "10000";
  app = await buildApp(false);
  await app.ready();

  for (const k of KEYS) {
    const u = randomUUID();
    await query(`INSERT INTO organization_unit (unit_id, name, code) VALUES ($1::uuid, $2, $3)`, [u, `${run} ${k}`, `${run}-${k}`]);
    if (UNITS[k]) await query(`UPDATE organization_unit SET hierarchy_path = $2::ltree WHERE unit_id = $1::uuid`, [u, UNITS[k]]);
    unit[k] = u;
  }
  // created_at a day ahead so the fixtures head every "recent" / "open" list regardless of other rows
  for (const k of KEYS) {
    const u = unit[k]!;
    const one = async (sql: string, params: unknown[]) => (await query(sql, params)).rows[0].id as string;
    const kase = await one(
      `INSERT INTO forensic_case (title, case_number, description, unit_id, created_at)
       VALUES ($1, $2, 'nl scope test', $3::uuid, NOW() + interval '1 day') RETURNING case_id AS id`,
      [label(k, "case"), `${run}-${k}`, u],
    );
    const evidence = await one(
      `INSERT INTO evidence_source (case_id, source_type, file_name, unit_id, created_at)
       VALUES ($1::uuid, 'image', $2, $3::uuid, NOW() + interval '1 day') RETURNING evidence_id AS id`,
      [kase, label(k, "evidence"), u],
    );
    const finding = await one(
      `INSERT INTO ai_finding (case_id, finding_type, severity, title, created_at)
       VALUES ($1::uuid, 'NLQ_SCOPE_TEST', 'HIGH', $2, NOW() + interval '1 day') RETURNING finding_id AS id`,
      [kase, label(k, "finding")],
    );
    const artifact = await one(
      `INSERT INTO artifact (case_id, artifact_type, created_at) VALUES ($1::uuid, $2, NOW() + interval '1 day') RETURNING artifact_id AS id`,
      [kase, label(k, "artifact")],
    );
    const report = await one(
      `INSERT INTO report (case_id, title, created_at) VALUES ($1::uuid, $2, NOW() + interval '1 day') RETURNING report_id AS id`,
      [kase, label(k, "report")],
    );
    ids[k] = { kase, evidence, finding, artifact, report };
  }
});

afterAll(async () => {
  if (!DB_READY) return;
  const all = KEYS.filter((k) => ids[k]).map((k) => ids[k]!);
  const col = (c: keyof Row) => all.map((r) => r[c]);
  const del = (sql: string, v: unknown[]) => query(sql, [v]).catch(() => undefined);
  await del(`DELETE FROM report WHERE report_id = ANY($1::uuid[])`, col("report"));
  await del(`DELETE FROM artifact WHERE artifact_id = ANY($1::uuid[])`, col("artifact"));
  await del(`DELETE FROM ai_finding WHERE finding_id = ANY($1::uuid[])`, col("finding"));
  await del(`DELETE FROM evidence_source WHERE evidence_id = ANY($1::uuid[])`, col("evidence"));
  await del(`DELETE FROM forensic_case WHERE case_id = ANY($1::uuid[])`, col("kase"));
  await del(`DELETE FROM organization_unit WHERE unit_id = ANY($1::uuid[])`, Object.values(unit));
  await app?.close().catch(() => undefined);
  vi.unstubAllEnvs();
});

describe("forensic: AM-P07-NL NL query is hierarchy-scoped (FR-008 path mode)", () => {
  // TH-DB-READY: the scope cases must never pass vacuously.
  it("requires the database (DB_READY)", () => {
    expect(DB_READY, "no database: the NL scope cases cannot run (set FORENSIC_DATABASE_URL)").toBe(true);
  });

  it.skipIf(!DB_READY)("SP Guntur: list / recent / severity / evidence-for-case / search patterns never return Krishna or unmapped rows; in-scope rows appear", async () => {
    const sp = await session(SP_GNT);
    const cases: Array<[string, keyof Row]> = [
      ["list open cases", "kase"],
      ["list open findings", "finding"],
      ["list open reports", "report"],
      ["findings with high severity", "finding"],
      ["show unreviewed findings", "finding"],
      ["show recent cases", "kase"],
      ["show recent findings", "finding"],
      ["show recent evidence", "evidence"],
      ["show recent artifacts", "artifact"],
      ["show recent reports", "report"],
      [`evidence for case ${run}`, "evidence"],
      [run, "kase"], // fallback full-text search over cases
    ];
    for (const [question, col] of cases) {
      const { status, body } = await ask(sp, question);
      expect(status, `${question}: ${JSON.stringify(body)}`).toBe(200);
      assertNoLeak(question, body);
      const text = resultText(body);
      expect(text, `${question}: in-scope GNT1 ${col} listed`).toContain(ids.GNT1![col]);
      expect(text, `${question}: in-scope GNT2 ${col} listed`).toContain(ids.GNT2![col]);
    }
    // a Krishna case reference resolves to nothing for SP Guntur
    const krs = await ask(sp, `evidence for case ${run}-KRS`);
    expect(krs.status).toBe(200);
    assertNoLeak("evidence for Krishna case", krs.body);
    expect(krs.body.data).toEqual([]);
  });

  it.skipIf(!DB_READY)("SP Guntur: counts equal the SQL ground truth for the scope (not the table total)", async () => {
    const sp = await session(SP_GNT);
    for (const [question, table] of [
      ["how many cases", "forensic_case"],
      ["how many findings", "ai_finding"],
      ["how many evidence", "evidence_source"],
      ["how many artifacts", "artifact"],
      ["how many reports", "report"],
    ] as const) {
      const lo = await groundCount(table, SP_GNT);
      const { status, body } = await ask(sp, question);
      expect(status).toBe(200);
      const count = Number(body.data[0].count);
      await expectCountMatchesGround(question, count, lo, await groundCount(table, SP_GNT));
      expect(count, `${question}: below the table total (the out-of-scope fixtures exist)`).toBeLessThan(await groundCount(table, DGP));
    }
  });

  it.skipIf(!DB_READY)("DGP ['ap'] sees the Krishna and unmapped rows; counts equal the state-wide ground truth", async () => {
    const dgp = await session(DGP);
    const recent = await ask(dgp, "show recent cases");
    expect(recent.status).toBe(200);
    for (const k of KEYS) expect(resultText(recent.body), k).toContain(ids[k]!.kase);
    const search = await ask(dgp, run);
    for (const k of KEYS) expect(resultText(search.body), k).toContain(ids[k]!.kase);
    const lo = await groundCount("ai_finding", DGP);
    const count = await ask(dgp, "how many findings");
    await expectCountMatchesGround("how many findings", Number(count.body.data[0].count), lo, await groundCount("ai_finding", DGP));
  });

  it.skipIf(!DB_READY)("AP session without postings → 403 SCOPE_NOT_RESOLVED", async () => {
    const none = await session([], "ap-police");
    const { status, body } = await ask(none, "show recent cases");
    expect(status).toBe(403);
    expect(body.error).toBe("SCOPE_NOT_RESOLVED");
  });
});
