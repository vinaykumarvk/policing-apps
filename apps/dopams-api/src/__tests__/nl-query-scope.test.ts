// AM-P07-NL (AP KAVACH P13): the dopams NL query (POST /api/v1/query) is hierarchy-scoped in FR-008 path mode.
// `npm run test:dopams -- nl-query-scope`
//
// Sessions are real platform-SSO exchanges (per-run Ed25519 key, only the public JWK reaches the app), as in
// packages/api-core/src/__tests__/fr008-scope-suite.ts. Fixture units: two Guntur stations (in SP Guntur's scope), one
// Krishna station and one unmapped unit (out of scope; unmapped = `ap`, D-9). Every fixture row carries the run marker
// and is removed in afterAll. The LLM provider is stubbed (no network call can happen): it reports "available" and
// would return free SQL over every alert — path mode must never consult it.
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateTestKeyPair, launchClaims, publicKeysJson, signLaunch, type TestKeyPair } from "../../../../packages/authz/src/__tests__/helpers";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";
import { getAuthToken } from "../test-helpers";
import * as llm from "../services/llm-provider";

vi.mock("../services/llm-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/llm-provider")>();
  return {
    ...actual,
    isLlmAvailable: vi.fn(async () => true),
    llmCompleteJson: vi.fn(async () => ({
      data: { sql: "SELECT alert_id, title FROM alert ORDER BY created_at DESC LIMIT 50", summary: "stub", entityType: "alert" },
    })),
  };
});

const SSO = "/api/v1/auth/platform-sso";
const UNITS = {
  GNT1: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101.ps_28140001",
  GNT2: "ap.rng_guntur.dst_2814.sdv_281402.cir_28140201.ps_28140002",
  KRS: "ap.rng_eluru.dst_2812.sdv_281201.cir_28120101.ps_28120001",
  UNMAPPED: null,
} as const;
type K = keyof typeof UNITS;
const KEYS = Object.keys(UNITS) as K[];
const IN_SCOPE: K[] = ["GNT1", "GNT2"];
const OUT_SCOPE: K[] = ["KRS", "UNMAPPED"];
const SP_GNT = ["ap.rng_guntur.dst_2814"];
const DGP = ["ap"];

const run = `nlq${randomUUID().replace(/-/g, "").slice(0, 10)}`;
const label = (k: K, what: string) => `${run} ${k} ${what}`;

let app: FastifyInstance;
let keys: TestKeyPair;
const unit: Partial<Record<K, string>> = {};
type Row = { alert: string; kase: string; lead: string; memo: string; subject: string; relative: string };
const ids: Partial<Record<K, Row>> = {};
let orphanMemo = "";
const links: string[] = [];

async function session(paths: string[], tenant = "ap-police"): Promise<string> {
  const token = await signLaunch(launchClaims({ a: "dopams", u: "admin", t: tenant, j: paths, postings: [] }), {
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

/** every id of one fixture key */
const idsOf = (k: K): string[] => [...Object.values(ids[k]!), ...(k === "UNMAPPED" ? [orphanMemo] : [])];

/** The result rows (table + citations), never the summary (which may echo the question). */
function resultText(body: Record<string, unknown>): string {
  return JSON.stringify({ table: body.table, citations: body.citations });
}

function assertNoLeak(question: string, body: Record<string, unknown>): void {
  const text = resultText(body);
  for (const k of OUT_SCOPE) {
    for (const id of idsOf(k)) expect(text, `${question}: out-of-scope ${k} id ${id}`).not.toContain(id);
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

/** Independent SQL ground truth (LEFT JOIN, not the route's scalar sub-select). */
async function groundCount(table: string, paths: string[]): Promise<number> {
  const res = await query(
    `SELECT COUNT(*)::int AS n FROM ${table} t LEFT JOIN organization_unit ou ON ou.unit_id = t.unit_id
     WHERE COALESCE(ou.hierarchy_path, 'ap'::ltree) <@ ANY($1::ltree[])`,
    [paths],
  );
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
    const alert = await one(
      `INSERT INTO alert (alert_type, title, severity, unit_id, created_at) VALUES ('NLQ_SCOPE_TEST', $1, 'HIGH', $2::uuid, NOW() + interval '1 day') RETURNING alert_id AS id`,
      [label(k, "alert"), u],
    );
    const kase = await one(
      `INSERT INTO dopams_case (title, unit_id, created_at) VALUES ($1, $2::uuid, NOW() + interval '1 day') RETURNING case_id AS id`,
      [label(k, "case"), u],
    );
    const lead = await one(
      `INSERT INTO lead (source_type, summary, unit_id, created_at) VALUES ('MANUAL', $1, $2::uuid, NOW() + interval '1 day') RETURNING lead_id AS id`,
      [label(k, "lead"), u],
    );
    const memo = await one(
      `INSERT INTO memo (lead_id, subject, body, created_at) VALUES ($1::uuid, $2, 'nl scope test', NOW() + interval '1 day') RETURNING memo_id AS id`,
      [lead, label(k, "memo")],
    );
    const subject = await one(
      `INSERT INTO subject_profile (full_name, aliases, risk_score, unit_id, created_at)
       VALUES ($1, $2::jsonb, 95, $3::uuid, NOW() + interval '1 day') RETURNING subject_id AS id`,
      [label(k, "subject"), JSON.stringify([`${run}alias`]), u],
    );
    const relative = await one(
      `INSERT INTO subject_family_member (subject_id, relationship_type, full_name) VALUES ($1::uuid, 'BROTHER', $2) RETURNING family_member_id AS id`,
      [subject, label(k, "relative")],
    );
    await query(`INSERT INTO case_subject (case_id, subject_id) VALUES ($1::uuid, $2::uuid)`, [kase, subject]);
    ids[k] = { alert, kase, lead, memo, subject, relative };
  }
  // a memo without a lead has no unit → unmapped (`ap`)
  orphanMemo = (
    await query(
      `INSERT INTO memo (subject, body, created_at) VALUES ($1, 'nl scope test', NOW() + interval '1 day') RETURNING memo_id AS id`,
      [label("UNMAPPED", "orphan memo")],
    )
  ).rows[0].id;
  // GNT1's subject is also linked to the Krishna case, and networked with GNT2 (in scope) and KRS / UNMAPPED (out)
  await query(`INSERT INTO case_subject (case_id, subject_id) VALUES ($1::uuid, $2::uuid)`, [ids.KRS!.kase, ids.GNT1!.subject]);
  for (const other of ["GNT2", "KRS", "UNMAPPED"] as K[]) {
    const [a, b] = [ids.GNT1!.subject, ids[other]!.subject].sort();
    links.push(
      (await query(`INSERT INTO subject_subject_link (subject_id_a, subject_id_b, relationship) VALUES ($1::uuid, $2::uuid, 'ASSOCIATE') RETURNING link_id AS id`, [a, b]))
        .rows[0].id,
    );
  }
});

afterAll(async () => {
  if (!DB_READY) return;
  const all = KEYS.filter((k) => ids[k]).map((k) => ids[k]!);
  const col = (c: keyof Row) => all.map((r) => r[c]);
  const del = (sql: string, v: unknown[]) => query(sql, [v]).catch(() => undefined);
  await del(`DELETE FROM subject_subject_link WHERE link_id = ANY($1::uuid[])`, links);
  await del(`DELETE FROM case_subject WHERE subject_id = ANY($1::uuid[])`, col("subject"));
  await del(`DELETE FROM subject_family_member WHERE family_member_id = ANY($1::uuid[])`, col("relative"));
  await del(`DELETE FROM memo WHERE memo_id = ANY($1::uuid[])`, [...col("memo"), orphanMemo].filter(Boolean));
  await del(`DELETE FROM lead WHERE lead_id = ANY($1::uuid[])`, col("lead"));
  await del(`DELETE FROM alert WHERE alert_id = ANY($1::uuid[])`, col("alert"));
  await del(`DELETE FROM dopams_case WHERE case_id = ANY($1::uuid[])`, col("kase"));
  await del(`DELETE FROM subject_profile WHERE subject_id = ANY($1::uuid[])`, col("subject"));
  await del(`DELETE FROM organization_unit WHERE unit_id = ANY($1::uuid[])`, Object.values(unit));
  await app?.close().catch(() => undefined);
  vi.unstubAllEnvs();
});

describe("dopams: AM-P07-NL NL query is hierarchy-scoped (FR-008 path mode)", () => {
  // TH-DB-READY: the scope cases must never pass vacuously.
  it("requires the database (DB_READY)", () => {
    expect(DB_READY, "no database: the NL scope cases cannot run (set DATABASE_URL)").toBe(true);
  });

  it.skipIf(!DB_READY)("SP Guntur: list / recent / severity / risk / person / search patterns never return Krishna or unmapped rows; in-scope rows appear", async () => {
    vi.mocked(llm.isLlmAvailable).mockClear();
    vi.mocked(llm.llmCompleteJson).mockClear();
    const sp = await session(SP_GNT);
    const expectIn: Array<[string, keyof Row]> = [
      ["list open alerts", "alert"],
      ["list open cases", "kase"],
      ["list open leads", "lead"],
      ["show recent alerts", "alert"],
      ["show recent cases", "kase"],
      ["show recent leads", "lead"],
      ["show recent memos", "memo"],
      ["show recent subjects", "subject"],
      ["alerts with high severity", "alert"],
      ["show high-risk subjects", "subject"],
      [`who is ${run}alias`, "subject"],
      [`${run}alias`, "subject"], // fallback cross-table search (aliases ILIKE)
      [`cases of ${label("GNT1", "subject")}`, "kase"],
      [`family of ${label("GNT1", "subject")}`, "relative"],
    ];
    for (const [question, col] of expectIn) {
      const { status, body } = await ask(sp, question);
      expect(status, `${question}: ${JSON.stringify(body)}`).toBe(200);
      expect(body.source, question).toBe("pattern");
      assertNoLeak(question, body);
      const text = resultText(body);
      expect(text, `${question}: in-scope GNT1 ${col} listed`).toContain(ids.GNT1![col]);
      if (!question.startsWith("cases of") && !question.startsWith("family of")) {
        expect(text, `${question}: in-scope GNT2 ${col} listed`).toContain(ids.GNT2![col]);
      }
    }
    // network: GNT1 ↔ GNT2 is listed; GNT1 ↔ KRS / UNMAPPED is not (both ends must be in scope)
    const net = await ask(sp, `network of ${label("GNT1", "subject")}`);
    expect(net.status).toBe(200);
    assertNoLeak("network", net.body);
    expect(resultText(net.body)).toContain(ids.GNT2!.subject);
    // a Krishna subject's own relatives / cases are not reachable by name
    for (const q of [`family of ${label("KRS", "relative")}`, `cases of ${label("KRS", "subject")}`]) {
      const r = await ask(sp, q);
      expect(r.status).toBe(200);
      assertNoLeak(q, r.body);
    }
    // path mode never consults the LLM (free SQL cannot be proven scoped), even though the stub reports available
    expect(llm.isLlmAvailable).not.toHaveBeenCalled();
    expect(llm.llmCompleteJson).not.toHaveBeenCalled();
  });

  it.skipIf(!DB_READY)("SP Guntur: counts equal the SQL ground truth for the scope (not the table total)", async () => {
    const sp = await session(SP_GNT);
    for (const [question, table] of [
      ["how many alerts", "alert"],
      ["how many cases", "dopams_case"],
      ["how many leads", "lead"],
      ["how many subjects", "subject_profile"],
    ] as const) {
      const lo = await groundCount(table, SP_GNT);
      const { status, body } = await ask(sp, question);
      expect(status).toBe(200);
      const count = Number(body.table.rows[0][0]);
      await expectCountMatchesGround(question, count, lo, await groundCount(table, SP_GNT));
      expect(count, `${question}: below the table total (the out-of-scope fixtures exist)`).toBeLessThan(await groundCount(table, DGP));
    }
  });

  it.skipIf(!DB_READY)("DGP ['ap'] sees the Krishna and unmapped rows; counts equal the state-wide ground truth", async () => {
    const dgp = await session(DGP);
    const recent = await ask(dgp, "show recent alerts");
    expect(recent.status).toBe(200);
    for (const k of KEYS) expect(resultText(recent.body), k).toContain(ids[k]!.alert);
    const memos = await ask(dgp, "show recent memos");
    expect(resultText(memos.body)).toContain(orphanMemo);
    const lo = await groundCount("alert", DGP);
    const count = await ask(dgp, "how many alerts");
    await expectCountMatchesGround("how many alerts", Number(count.body.table.rows[0][0]), lo, await groundCount("alert", DGP));
  });

  it.skipIf(!DB_READY)("AP session without postings → 403 SCOPE_NOT_RESOLVED", async () => {
    const none = await session([], "ap-police");
    const { status, body } = await ask(none, "show recent alerts");
    expect(status).toBe(403);
    expect(body.error).toBe("SCOPE_NOT_RESOLVED");
  });

  it.skipIf(!DB_READY)("legacy mode (direct login) is unchanged: the LLM path still runs first (stubbed, no network)", async () => {
    vi.mocked(llm.llmCompleteJson).mockClear();
    const direct = await getAuthToken(app, "admin", "password");
    const { status, body } = await ask(direct, "show recent alerts");
    expect(status).toBe(200);
    expect(body.source).toBe("llm");
    expect(llm.llmCompleteJson).toHaveBeenCalledTimes(1);
  });
});
