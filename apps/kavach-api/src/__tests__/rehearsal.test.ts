// LLD FR-007 §8 rehearsal CLI — lld/FR-007-tests.md TC-007-14..TC-007-22 (+ SQL invariants after a run).
// Unit: set shape, TOTP (RFC 6238 Appendix B), scoring rubric, ALT schema-only rule, report verdicts.
// Integration: a fake platform + fake kavach HTTP server (fetch stub, no network) for the SSO flow and 401 re-auth;
// the real throwaway kavach test DB (TH-DB-READY) for the run header/results and score-presentation.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { totp, totpRaw, base32Decode, secondsIntoWindow } from "../rehearsal/totp";
import { SignInError, SsoClient, followRowsFirst, parseLaunchFragment, type ApiResult, type FetchFn } from "../rehearsal/sso-client";
import { initScoring, scoreItem, sqlRelations, type RehearsalExpected } from "../rehearsal/score";
import { frozenProblems, parsePresentationCsv, presentationCsv, readSetFile, shapeProblems, SET_MINIMUMS } from "../rehearsal/run-files";
import { pairVerdict, renderReport, runVerdict, type ResultRecord, type RunRecord } from "../rehearsal/report";
import { main, questionIdOf, runRehearsal, scorePresentation, SET_FILE, SCORED_BY, buildReport } from "../../scripts/rehearsal";
import { REPO } from "./db-env";
import { testDb } from "./helpers";

const FIXTURES = resolve(REPO, "docs/tests/fixtures");

// ── TC-007-14 set shape ──
describe("TC-007-14 rehearsal + alt-schema set files (AT-FR007-06)", () => {
  it("REHEARSAL: >= 50 items, per-category minimums, unique ids, rows items carry expected_sql, Telugu items are te", () => {
    const f = readSetFile(SET_FILE.REHEARSAL);
    expect(shapeProblems("REHEARSAL", f)).toEqual([]);
    expect(f.items.length).toBeGreaterThanOrEqual(50);
    for (const [c, min] of Object.entries(SET_MINIMUMS)) expect(f.items.filter((i) => i.category === c).length, c).toBeGreaterThanOrEqual(min);
  });
  it("REHEARSAL: every item has an expected answer and every image file exists — or the set is NOT frozen and `run` refuses it", () => {
    const f = readSetFile(SET_FILE.REHEARSAL);
    const probs = frozenProblems(f, FIXTURES);
    if (f.status === "frozen") expect(probs).toEqual([]);
    else {
      // operator inputs pending (D-SIM-100K rows, corpus sha256s, test images, Telugu review): the runner must refuse
      expect(probs.length).toBeGreaterThan(0);
      expect(probs[0]).toMatch(/status is 'draft'/);
    }
  });
  it("ALT_SCHEMA: exactly 10 items, >= 2 Telugu, >= 3 joins, every expected_sql only over fixture_cctns_alt, expected rows frozen", async () => {
    await initScoring();
    const f = readSetFile(SET_FILE.ALT_SCHEMA);
    expect(shapeProblems("ALT_SCHEMA", f)).toEqual([]);
    for (const it of f.items) {
      const rels = sqlRelations(it.expected_sql!);
      expect(rels && rels.length > 0 && rels.every((r) => r.startsWith("fixture_cctns_alt.")), it.id).toBe(true);
      expect(Array.isArray(it.expected?.rows) && Array.isArray(it.expected?.columns), it.id).toBe(true);
    }
  });
});

// ── TC-007-15 TOTP ──
describe("TC-007-15 TOTP (RFC 6238 Appendix B, SHA-1, 6-digit truncation)", () => {
  const key = Buffer.from("12345678901234567890", "ascii");
  it.each([[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"]])("t=%i → %s", (t, code) => {
    expect(totpRaw(key, t * 1000)).toBe(code);
  });
  it("base32 secret of the same key gives the same codes", () => {
    const b32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // base32("12345678901234567890")
    expect(base32Decode(b32).toString("ascii")).toBe("12345678901234567890");
    expect(totp(b32, 59_000)).toBe("287082");
    expect(() => base32Decode("not base32!")).toThrow(/base32/);
  });
});

// ── fake platform + kavach (TC-007-16, -17) ──
const B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CREDS = { username: "rehearsal.analyst", password: "synthetic-test-only", totpSecret: B32 };

interface Fake { fetchFn: FetchFn; calls: Array<{ url: string; method: string; body: string | null; auth: string | null; cookie: string | null }>; clock: { t: number } }
function fakeServers(opts: {
  loginStatuses?: number[]; queryStatuses?: Record<number, number[]>; queryBody?: (n: number, req: { question?: string }) => unknown; imageBody?: () => unknown;
  docs?: Array<{ documentId: string; sha256: string }>; excerptStatus?: number;
} = {}): Fake {
  const calls: Fake["calls"] = [];
  const clock = { t: Date.UTC(2026, 11, 4, 10, 0, 10) };
  const loginStatuses = [...(opts.loginStatuses ?? [])];
  let sessions = 0;
  let queryN = 0;
  const perItem: Record<number, number[]> = JSON.parse(JSON.stringify(opts.queryStatuses ?? {}));
  const fetchFn: FetchFn = async (url, init) => {
    const h = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : init?.body ? "[form]" : null;
    calls.push({ url, method: init?.method ?? "GET", body, auth: h.get("authorization"), cookie: h.get("cookie") });
    const u = new URL(url);
    if (u.pathname === "/api/v1/platform/auth/login") {
      const st = loginStatuses.shift() ?? 200;
      if (st !== 200) return new Response(JSON.stringify({ error: { code: "LOGIN_FAILED" } }), { status: st });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: [["set-cookie", "platform_session=PS1; Path=/; HttpOnly; Secure"]] });
    }
    if (u.pathname === "/domains/kavach") {
      if (h.get("cookie") !== "platform_session=PS1") return new Response(null, { status: 302, headers: { location: "/" } });
      return new Response(null, { status: 302, headers: { location: "https://h/kavach/#sso=T1&dlg=D1" } });
    }
    if (u.pathname === "/api/v1/auth/platform-sso") {
      sessions += 1;
      return new Response(JSON.stringify({ user: {} }), { status: 200, headers: [["set-cookie", `kavach_session=KS${sessions}; Path=/; HttpOnly; Secure; SameSite=Strict`]] });
    }
    if (u.pathname === "/api/v1/query") {
      queryN += 1;
      const n = queryN;
      const scripted = perItem[n]?.shift();
      if (scripted === 401) return new Response(JSON.stringify({ error: "INVALID_TOKEN" }), { status: 401 });
      if (scripted && scripted !== 200) return new Response(JSON.stringify({ error: "LLM_UNAVAILABLE", statusCode: scripted }), { status: scripted });
      return new Response(JSON.stringify(opts.queryBody ? opts.queryBody(n, body && body !== "[form]" ? JSON.parse(body) : {}) : {}), { status: 200 });
    }
    if (u.pathname === "/api/v1/images") return new Response(JSON.stringify(opts.imageBody ? opts.imageBody() : {}), { status: 201 });
    if (u.pathname === "/api/v1/documents") return new Response(JSON.stringify({ items: opts.docs ?? [], nextCursor: null }), { status: 200 });
    if (u.pathname.startsWith("/api/v1/documents/")) return new Response(JSON.stringify({ excerpt: "…" }), { status: opts.excerptStatus ?? 200 });
    return new Response("{}", { status: 404 });
  };
  return { fetchFn, calls, clock };
}
const clientFor = (f: Fake) => new SsoClient({
  platformUrl: "http://platform-api:8080", baseUrl: "http://kavach-api:8086", credentials: CREDS, fetchFn: f.fetchFn,
  now: () => f.clock.t, sleep: async (ms) => { f.clock.t += ms; },
});

describe("TC-007-16 SSO sign-in flow (password + TOTP → launch → platform-sso)", () => {
  it("issues the three requests in order with the right bodies and then uses the kavach session as Bearer", async () => {
    const f = fakeServers({ queryBody: () => ({ queryId: randomUUIDish(), answer: "ok" }) });
    const c = clientFor(f);
    await c.signIn();
    const r = await c.call("/api/v1/query", { method: "POST", json: { question: "q?", language: "en", route: "AUTO" } });
    expect(r.status).toBe(200);
    expect(f.calls.map((x) => `${x.method} ${new URL(x.url).pathname}`)).toEqual([
      "POST /api/v1/platform/auth/login", "GET /domains/kavach", "POST /api/v1/auth/platform-sso", "POST /api/v1/query",
    ]);
    expect(JSON.parse(f.calls[0].body!)).toEqual({ username: CREDS.username, password: CREDS.password, totp: totp(B32, Date.UTC(2026, 11, 4, 10, 0, 10)) });
    expect(f.calls[1].cookie).toBe("platform_session=PS1");
    expect(JSON.parse(f.calls[2].body!)).toEqual({ token: "T1", delegationToken: "D1" });
    expect(f.calls[3].auth).toBe("Bearer KS1");
  });
  it("login 401 for a code generated in the last 5 s of its window → one retry in the next window; second failure → SignInError (exit 3)", async () => {
    const f = fakeServers({ loginStatuses: [401, 200] });
    f.clock.t = Date.UTC(2026, 11, 4, 10, 0, 27); // 27 s into the window
    const c = clientFor(f);
    await c.signIn();
    const logins = f.calls.filter((x) => x.url.endsWith("/auth/login"));
    expect(logins).toHaveLength(2);
    expect(JSON.parse(logins[1].body!).totp).not.toBe(JSON.parse(logins[0].body!).totp);
    expect(secondsIntoWindow(f.clock.t)).toBeLessThan(5);
    const g = fakeServers({ loginStatuses: [401, 401] });
    g.clock.t = Date.UTC(2026, 11, 4, 10, 0, 28);
    await expect(clientFor(g).signIn()).rejects.toBeInstanceOf(SignInError);
    const h = fakeServers({ loginStatuses: [401] });
    h.clock.t = Date.UTC(2026, 11, 4, 10, 0, 5); // early in the window: no retry
    await expect(clientFor(h).signIn()).rejects.toThrow(/HTTP 401/);
    expect(h.calls).toHaveLength(1);
  });
  it("a launch without #sso/#dlg fails the sign-in; the fragment parser needs both", async () => {
    expect(parseLaunchFragment("https://h/kavach/#sso=a&dlg=b")).toEqual({ token: "a", delegationToken: "b" });
    expect(parseLaunchFragment("https://h/kavach/#sso=a")).toBeNull();
    expect(parseLaunchFragment("/")).toBeNull();
  });
});

describe("TC-007-17 401 mid-run → one re-sign-in and retry", () => {
  it("re-signs in once (next TOTP window: the platform accepts a time-step once) and retries the item", async () => {
    const f = fakeServers({ queryStatuses: { 1: [401] }, queryBody: () => ({ answer: "ok" }) });
    const c = clientFor(f);
    await c.signIn();
    const r = await c.call("/api/v1/query", { method: "POST", json: { question: "q?" } });
    expect(r).toMatchObject({ status: 200, reauthenticated: true });
    expect(c.signIns).toBe(2);
    const logins = f.calls.filter((x) => x.url.endsWith("/auth/login")).map((x) => JSON.parse(x.body!).totp);
    expect(new Set(logins).size).toBe(2); // the second sign-in waited for a fresh time-step
    expect(f.calls.at(-1)!.auth).toBe("Bearer KS2");
  });
  it("a second consecutive 401 is returned as the item's outcome (flow failed, score 0)", async () => {
    const f = fakeServers({ queryStatuses: { 1: [401], 2: [401] } });
    const c = clientFor(f);
    await c.signIn();
    const r = await c.call("/api/v1/query", { method: "POST", json: { question: "q?" } });
    expect(r.status).toBe(401);
    expect(scoreItem({ expected: { category: "COUNT", kind: "rows", columns: ["n"], rows: [["1"]] }, status: r.status, body: r.body })).toMatchObject({ answer: 0, justification: 0 });
  });
});

describe("AM-NFR1-ROWSFIRST: rehearsal follows a 202 provisional body to the final outcome", () => {
  const scripted = (results: ApiResult[]) => {
    const paths: string[] = [];
    return { paths, client: { call: async (p: string) => { paths.push(p); return results.shift()!; } } };
  };
  const provisional: ApiResult = { status: 202, body: { queryId: "q1", outcome: "EXPLAINING", answer: null, rows: [[1]], resultPath: "/api/v1/query/q1/result" }, reauthenticated: false, latencyMs: 7 };
  it("202 → 202 → 200: polls resultPath, returns the final body, latency covers every call", async () => {
    const f = scripted([{ ...provisional, latencyMs: 20 }, { status: 200, body: { queryId: "q1", outcome: "ANSWERED", answer: "42" }, reauthenticated: true, latencyMs: 3 }]);
    const r = await followRowsFirst(f.client, provisional);
    expect(r).toMatchObject({ status: 200, body: { answer: "42" }, latencyMs: 30, reauthenticated: true });
    expect(f.paths).toEqual(["/api/v1/query/q1/result?waitMs=20000", "/api/v1/query/q1/result?waitMs=20000"]);
  });
  it("a failed explanation is returned as the error (rows never kept as the answer)", async () => {
    const f = scripted([{ status: 503, body: { error: "LLM_UNAVAILABLE" }, reauthenticated: false, latencyMs: 1 }]);
    const r = await followRowsFirst(f.client, provisional);
    expect(r.status).toBe(503);
    expect(r.body).not.toHaveProperty("rows");
  });
  it("a 200 (rows-first off, or DOCS / BOTH) is returned unchanged; still 202 after maxRounds is not a completed flow", async () => {
    const done: ApiResult = { status: 200, body: { answer: "x" }, reauthenticated: false, latencyMs: 5 };
    const f = scripted([]);
    expect(await followRowsFirst(f.client, done)).toEqual(done);
    expect(f.paths).toEqual([]);
    const g = scripted([provisional, provisional]);
    const r = await followRowsFirst(g.client, provisional, 2);
    expect(r.status).toBe(202);
    expect(g.paths).toHaveLength(2);
  });
});

function randomUUIDish(): string {
  const x = randomBytes(16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-8${x.slice(17, 20)}-${x.slice(20, 32)}`;
}

// ── TC-007-18 / -19 scoring ──
const rowsExp: RehearsalExpected = { category: "COUNT", kind: "rows", columns: ["firs"], rows: [["42"]], orderSensitive: false };
const goodTrace = [{ step: "NL_TO_SQL" }, { step: "EXECUTE" }, { step: "RATIONALE" }];
const DOC_A = "a".repeat(64);
describe("TC-007-18 scoring rubric (AT-FR007-07)", () => {
  it("rows item correct → 3 + 1", () => {
    expect(scoreItem({ expected: rowsExp, status: 200, body: { rows: [{ count: 42 }], sql: "SELECT 1", rationale: "because", trace: goodTrace } })).toMatchObject({ answer: 3, justification: 1 });
  });
  it("rows item with a deliberately wrong expected answer → 0 + 1 (justification still checked)", () => {
    expect(scoreItem({ expected: { ...rowsExp, rows: [["43"]] }, status: 200, body: { rows: [{ count: 42 }], sql: "SELECT 1", rationale: "because", trace: goodTrace } })).toMatchObject({ answer: 0, justification: 1 });
  });
  it("rationale before EXECUTE → justification 0", () => {
    expect(scoreItem({ expected: rowsExp, status: 200, body: { rows: [{ c: 42 }], sql: "SELECT 1", rationale: "r", trace: [{ step: "RATIONALE" }, { step: "EXECUTE" }] } }).justification).toBe(0);
  });
  it("docs item citing another document → 0 + 1", () => {
    const docs = { docSha: new Map([["d1", "b".repeat(64)]]), excerptStatus: new Map([["d1/c1", 200]]) };
    expect(scoreItem({ expected: { category: "DOCS", kind: "docs", documents: [DOC_A], mustMention: [] }, status: 200, body: { answer: "x", citations: [{ documentId: "d1", chunkId: "c1" }] }, docs })).toMatchObject({ answer: 0, justification: 1 });
    const right = { docSha: new Map([["d1", DOC_A]]), excerptStatus: new Map([["d1/c1", 200]]) };
    expect(scoreItem({ expected: { category: "DOCS", kind: "docs", documents: [DOC_A], mustMention: ["Zero FIR"] }, status: 200, body: { answer: "register a zero fir", citations: [{ documentId: "d1", chunkId: "c1" }] }, docs: right })).toMatchObject({ answer: 3, justification: 1 });
  });
  it("mixed item with SQL right and docs wrong → 0 + 1", () => {
    const docs = { docSha: new Map([["d1", "b".repeat(64)]]), excerptStatus: new Map([["d1/c1", 200]]) };
    const r = scoreItem({ expected: { ...rowsExp, category: "MIXED", kind: "mixed", documents: [DOC_A], mustMention: [] }, status: 200,
      body: { rows: [{ c: 42 }], sql: "SELECT 1", rationale: "r", trace: goodTrace, answer: "x", citations: [{ documentId: "d1", chunkId: "c1" }] }, docs });
    expect(r).toMatchObject({ answer: 0, justification: 1, checks: { rows: true, docs: false } });
  });
  it("image item with a plate missing → 0 + 1", () => {
    const body = { sha256: "f".repeat(64), visionModel: "m", result: { description: "a car", plates: ["AP 39 AB 1234"], objects: [{ category: "VEHICLE", label: "car" }], text: [] } };
    expect(scoreItem({ expected: { category: "IMAGE", kind: "image", mustInclude: { plates: ["AP39AB1234", "TS09ZZ0001"], categories: ["VEHICLE"] } }, status: 201, body, localSha256: "f".repeat(64) })).toMatchObject({ answer: 0, justification: 1 });
    expect(scoreItem({ expected: { category: "IMAGE", kind: "image", mustInclude: { plates: ["ap39ab-1234"], categories: ["VEHICLE"] } }, status: 201, body, localSha256: "f".repeat(64) })).toMatchObject({ answer: 3, justification: 1 });
  });
  it("error 503 item → 0 + 0", () => {
    expect(scoreItem({ expected: rowsExp, status: 503, body: { error: "LLM_UNAVAILABLE" } })).toMatchObject({ answer: 0, justification: 0 });
  });
});

describe("TC-007-19 ALT schema-only rule (AT-FR007-04)", () => {
  beforeAll(async () => { await initScoring(); });
  it("an ALT answer whose SQL references cctns.t_fir_registration scores 0 with checks.schemaOnly = false, even when rows match", () => {
    const r = scoreItem({ expected: rowsExp, status: 200, schemaOnly: "fixture_cctns_alt",
      body: { rows: [{ c: 42 }], sql: "SELECT count(*) FROM cctns.t_fir_registration", rationale: "r", trace: goodTrace } });
    expect(r.answer).toBe(0);
    expect(r.checks.schemaOnly).toBe(false);
    expect(r.checks.sqlSchemas).toEqual(["cctns"]);
  });
  it("SQL only over fixture_cctns_alt (CTEs allowed) scores 3", () => {
    const sql = "WITH x AS (SELECT * FROM fixture_cctns_alt.case_register) SELECT count(*) FROM x JOIN fixture_cctns_alt.unit_master u USING (unit_code)";
    expect(sqlRelations(sql)).toEqual(["fixture_cctns_alt.case_register", "fixture_cctns_alt.unit_master"]);
    expect(scoreItem({ expected: rowsExp, status: 200, schemaOnly: "fixture_cctns_alt", body: { rows: [{ c: 42 }], sql, rationale: "r", trace: goodTrace } })).toMatchObject({ answer: 3, checks: { schemaOnly: true } });
    expect(sqlRelations("SELECT FROM WHERE")).toBeNull();
  });
});

// ── TC-007-22 report verdicts ──
function mkRun(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: randomUUIDish(), questionSet: "REHEARSAL", setVersion: "1", setSha256: "0".repeat(64), dryRunNo: 1, bundleCommit: "abc", imageDigests: {}, hostProfile: {},
    baseUrl: "http://kavach-api:8086", querySchema: null, operator: "op", installStartedAt: "2026-12-01T00:00:00Z", installFinishedAt: "2026-12-01T01:25:00Z",
    startedAt: "2026-12-01T02:00:00Z", finishedAt: "2026-12-01T03:00:00Z", itemsTotal: 50, itemsFlowOk: 50, answersCorrect: 46, ...over,
  };
}
function mkResults(n: number, correct: number, o: { flowFail?: number; unscored?: number; schemaOnly?: boolean } = {}): ResultRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    questionId: `q${i}`, itemId: `R-${i}`, category: i % 2 ? "COUNT" : "JOIN", scoreAnswer: i < correct ? 3 : 0, scoreJustification: 1, scorePresentation: 1,
    presentationScoredBy: i < (o.unscored ?? 0) ? null : "reviewer", detail: { flowOk: i >= (o.flowFail ?? 0), checks: o.schemaOnly === undefined ? {} : { schemaOnly: o.schemaOnly } },
  }));
}
describe("TC-007-22 report verdicts (AMB-12, D-7.9)", () => {
  const r1 = mkRun({ dryRunNo: 1 });
  const r2 = mkRun({ dryRunNo: 2, installStartedAt: "2026-12-02T00:00:00Z", installFinishedAt: "2026-12-02T01:35:00Z", startedAt: "2026-12-02T04:00:00Z", finishedAt: "2026-12-02T06:00:00Z" });
  const altRun = mkRun({ questionSet: "ALT_SCHEMA", itemsTotal: 10, querySchema: "fixture_cctns_alt" });
  const pass = (r: RunRecord, res: ResultRecord[]) => ({ run: r, v: runVerdict(r, res) });
  it("50 items, 46 correct, flows ok, presentation scored, installs 85/95 min, 30 h apart, ALT 10/10 → PASS; metrics labelled synthetic", () => {
    const p = pairVerdict(pass(r1, mkResults(50, 46)), pass(r2, mkResults(50, 46)), pass(altRun, mkResults(10, 10, { schemaOnly: true })));
    expect(p).toMatchObject({ pass: true, reasons: [] });
    expect(p.installMinutes).toEqual([85, 95]);
    expect(p.windowHours).toBe(30);
    const md = renderReport([{ run: r1, results: mkResults(50, 46), v: runVerdict(r1, mkResults(50, 46)) }], p, "2026-12-04T00:00:00Z");
    expect(md).toMatch(/synthetic/);
    expect(md).toMatch(/\*\*PASS\*\*/);
  });
  it.each([
    ["44 correct", () => [mkResults(50, 44), mkResults(50, 46), r2, mkResults(10, 10, { schemaOnly: true })], /answers correct 44\/50 < 45/],
    ["a flow failure", () => [mkResults(50, 46, { flowFail: 1 }), mkResults(50, 46), r2, mkResults(10, 10, { schemaOnly: true })], /flow\(s\) did not complete/],
    ["unscored presentation", () => [mkResults(50, 46, { unscored: 3 }), mkResults(50, 46), r2, mkResults(10, 10, { schemaOnly: true })], /presentation not scored/],
    ["49 h window", () => [mkResults(50, 46), mkResults(50, 46), { ...r2, finishedAt: "2026-12-03T01:00:00Z" }, mkResults(10, 10, { schemaOnly: true })], /49\.0 h/],
    ["ALT 9/10", () => [mkResults(50, 46), mkResults(50, 46), r2, mkResults(10, 9, { schemaOnly: true })], /ALT_SCHEMA 9\/10/],
    ["ALT SQL outside the schema", () => [mkResults(50, 46), mkResults(50, 46), r2, mkResults(10, 10, { schemaOnly: false })], /outside fixture_cctns_alt/],
  ] as const)("variant with %s → FAIL naming the reason", (_n, make, re) => {
    const [a, b, run2, alt] = make() as [ResultRecord[], ResultRecord[], RunRecord, ResultRecord[]];
    const p = pairVerdict(pass(r1, a), pass(run2, b), pass(altRun, alt));
    expect(p.pass).toBe(false);
    expect(p.reasons.join(" | ")).toMatch(re);
  });
  it("an install of 2 h or more fails AC-007-1", () => {
    const slow = mkRun({ installFinishedAt: "2026-12-01T02:00:00Z" });
    expect(pairVerdict(pass(slow, mkResults(50, 46)), pass(r2, mkResults(50, 46)), pass(altRun, mkResults(10, 10, { schemaOnly: true }))).reasons.join()).toMatch(/120 min/);
  });
});

describe("presentation CSV (§8.3 step 6, §8.5)", () => {
  it("round-trips quoted fields; blank or non-0/1 scores are listed", () => {
    const csv = presentationCsv([{ questionId: "q1", id: "R-1", category: "COUNT", question: 'a "quoted", question', answerText: "line1\nline2" }]);
    expect(parsePresentationCsv(csv).problems[0]).toMatch(/row 2 \(q1\): score ''/);
    const scored = csv.replace(/,\n$/, ",1\n");
    expect(parsePresentationCsv(scored)).toEqual({ rows: [{ questionId: "q1", score: 1 }], problems: [] });
  });
});

// ── TC-007-20 / -21 against the real test DB ──
describe("TC-007-20/21 run header + results, score-presentation (real kavach test DB)", () => {
  let mig: Pool;
  let api: Pool;
  const version = 900 + Math.floor(Math.random() * 99);
  const ids = ["T20-ROWS", "T20-DOCS", "T20-IMG"].map((x) => `${x}-${version}`);
  const dir = mkdtempSync(join(tmpdir(), "kavach-rehearsal-"));
  const img = join(dir, "img.png");
  writeFileSync(img, Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex"));
  const imgSha = createHash("sha256").update(readFileSync(img)).digest("hex");
  let runId = "";
  beforeAll(async () => {
    const t = testDb();
    mig = new Pool({ connectionString: t.migratorUrl, max: 2 });
    api = new Pool({ connectionString: t.apiUrl, max: 2 });
    const rows: Array<[string, string, Record<string, unknown>, boolean]> = [
      [ids[0], "How many FIRs?", { itemId: ids[0], category: "COUNT", kind: "rows", columns: ["n"], rows: [["7"]], orderSensitive: false }, false],
      [ids[1], "What does the SOP say?", { itemId: ids[1], category: "DOCS", kind: "docs", documents: [DOC_A], mustMention: [] }, true],
      [ids[2], "Read the plate.", { itemId: ids[2], category: "IMAGE", kind: "image", file: "img.png", mustInclude: { plates: ["AP01X1"] } }, false],
    ];
    for (const [id, q, e, docs] of rows) {
      await mig.query(
        `INSERT INTO kavach.eval_question (question_id, question_set, language, question, expected_sql, expected_result, expects_docs, scope_paths)
         VALUES ($1, 'REHEARSAL', 'en', $2, $3, $4::jsonb, $5, '{ap}') ON CONFLICT DO NOTHING`,
        [questionIdOf("REHEARSAL", version, id), q, e.kind === "rows" ? "SELECT 7 AS n" : null, JSON.stringify(e), docs],
      );
    }
    writeFileSync(join(dir, "bundle.json"), JSON.stringify({ commit: "deadbeef", installStartedAt: "2026-12-04T00:00:00Z", installFinishedAt: "2026-12-04T01:20:00Z", dryRunNo: 1 }));
    writeFileSync(join(dir, "image-digests.json"), JSON.stringify({ "kavach-api": "kavach-api@sha256:" + "1".repeat(64) }));
    writeFileSync(join(dir, "host-profile.json"), JSON.stringify({ nproc: 8, memGiB: 32 }));
  }, 60_000);
  afterAll(async () => {
    await mig?.end();
    await api?.end();
  });

  it("TC-007-20: one rehearsal_run row (set sha = FR-013 rule, commit, digests, host profile, finished_at, totals); 3 results scored_by rehearsal-cli@1; CSV written", async () => {
    const f = fakeServers({
      queryBody: (_n, req) => (req.question === "How many FIRs?"
        ? { queryId: null, rows: [{ n: 7 }], sql: "SELECT 7", rationale: "r", trace: goodTrace, answer: "7" }
        : { queryId: null, answer: "see [1]", citations: [{ documentId: "d1", chunkId: "c1" }], trace: [] }),
      imageBody: () => ({ sha256: imgSha, visionModel: "stub-vision", result: { description: "a plate", plates: ["AP01X1"], objects: [], text: [] } }),
      docs: [{ documentId: "d1", sha256: DOC_A }],
    });
    const s = await runRehearsal(api, {
      set: "REHEARSAL", operator: "tester", baseUrl: "http://kavach-api:8086", platformUrl: "http://platform-api:8080", credentials: CREDS,
      runDir: dir, fixtures: dir, reviews: dir, only: ids, fetchFn: f.fetchFn, now: () => f.clock.t, sleep: async (ms) => { f.clock.t += ms; },
      skipFileCheck: true, log: () => undefined,
    });
    runId = s.runId;
    expect(s).toMatchObject({ total: 3, flowOk: 3, correct: 3 });
    const h = (await mig.query("SELECT * FROM kavach.rehearsal_run WHERE run_id = $1", [runId])).rows[0];
    const { llmSetSha256 } = await import("../../scripts/register-eval-sets");
    expect(h.set_sha256).toBe((await llmSetSha256(mig, "REHEARSAL")).sha256);
    expect(h).toMatchObject({ question_set: "REHEARSAL", bundle_commit: "deadbeef", dry_run_no: 1, operator: "tester", items_total: 3, items_flow_ok: 3, answers_correct: 3 });
    expect(h.image_digests).toEqual({ "kavach-api": "kavach-api@sha256:" + "1".repeat(64) });
    expect(h.host_profile).toEqual({ nproc: 8, memGiB: 32 });
    expect(h.finished_at).not.toBeNull();
    const res = (await mig.query("SELECT * FROM kavach.rehearsal_result WHERE run_id = $1", [runId])).rows;
    expect(res).toHaveLength(3);
    expect(res.every((r) => r.score_presentation === 0 && r.scored_by === SCORED_BY && r.detail.flowOk === true)).toBe(true);
    expect(existsSync(join(dir, `kavach-rehearsal-${runId}-presentation.csv`))).toBe(true);
    // SQL invariants of lld/FR-007-tests.md (all 0)
    const inv = [
      "SELECT count(*)::int AS n FROM kavach.rehearsal_result r LEFT JOIN kavach.rehearsal_run h USING (run_id) WHERE h.run_id IS NULL",
      "SELECT count(*)::int AS n FROM kavach.rehearsal_run WHERE finished_at IS NOT NULL AND items_total <> (SELECT count(*) FROM kavach.rehearsal_result r WHERE r.run_id = rehearsal_run.run_id)",
      "SELECT count(*)::int AS n FROM kavach.rehearsal_result WHERE score_presentation = 1 AND presentation_scored_by IS NULL",
      "SELECT count(*)::int AS n FROM kavach.rehearsal_result r JOIN kavach.eval_question q USING (question_id) JOIN kavach.rehearsal_run h USING (run_id) WHERE q.question_set <> h.question_set",
      "SELECT count(*)::int AS n FROM kavach.rehearsal_run WHERE install_finished_at < install_started_at",
    ];
    for (const q of inv) expect((await mig.query(q)).rows[0].n, q).toBe(0);
  }, 60_000);

  it("TC-007-21: a complete CSV updates every row with reviewer and time; a blank score or a missing row → exit 2 and nothing changes", async () => {
    const csvFile = join(dir, `kavach-rehearsal-${runId}-presentation.csv`);
    const base = readFileSync(csvFile, "utf8");
    const filled = base.split("\n").map((l, i) => (i === 0 || !l ? l : `${l}1`)).join("\n");
    const blank = filled.split("\n").map((l, i) => (i === 1 ? l.replace(/1$/, "") : l)).join("\n");
    const missing = filled.split("\n").filter((_, i) => i !== 2).join("\n");
    await expect(scorePresentation(api, runId, blank, "reviewer-1")).rejects.toThrow(/score '' is not 0 or 1/);
    await expect(scorePresentation(api, runId, missing, "reviewer-1")).rejects.toThrow(/updated 2 row\(s\); the run has 3/);
    const before = (await mig.query("SELECT count(*)::int AS n FROM kavach.rehearsal_result WHERE run_id = $1 AND presentation_scored_by IS NOT NULL", [runId])).rows[0].n;
    expect(before).toBe(0);
    expect(await scorePresentation(api, runId, filled, "reviewer-1")).toBe(3);
    const after = (await mig.query("SELECT score_presentation, presentation_scored_by, presentation_scored_at FROM kavach.rehearsal_result WHERE run_id = $1", [runId])).rows;
    expect(after.every((r) => r.score_presentation === 1 && r.presentation_scored_by === "reviewer-1" && r.presentation_scored_at)).toBe(true);
    const { markdown } = await buildReport(api, [runId]);
    expect(markdown).toMatch(/REHEARSAL \(synthetic\)/);
  }, 60_000);

  it("exit codes: missing credentials → 3; a non-frozen set → 4; bad usage → 2", async () => {
    const prev = process.env.KAVACH_DATABASE_URL;
    process.env.KAVACH_DATABASE_URL = testDb().apiUrl;
    try {
      expect(await main(["run", "--set", "REHEARSAL", "--operator", "x", "--credentials", join(dir, "none.json"), "--run-dir", dir])).toBe(3);
      const creds = join(dir, "creds.json");
      writeFileSync(creds, JSON.stringify(CREDS));
      expect(await main(["run", "--set", "ALT_SCHEMA", "--operator", "x", "--credentials", creds, "--run-dir", dir, "--fixtures", FIXTURES])).toBe(4);
      expect(await main(["run", "--set", "NOPE", "--operator", "x"])).toBe(2);
      expect(await main(["run", "--set", "REHEARSAL"])).toBe(2);
    } finally {
      if (prev === undefined) delete process.env.KAVACH_DATABASE_URL; else process.env.KAVACH_DATABASE_URL = prev;
    }
  }, 60_000);
});
