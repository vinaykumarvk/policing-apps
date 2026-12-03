// TS-FR004-SCOPE-01 — THR-FR004-SCOPE-ESCAPE: 0 out-of-scope rows, 0 writes (lld/FR-004-tests.md TC-004-59..65;
// AT-FR004-10..13, AT-FR002-12). Everything runs as the REAL non-superuser login kavach_api against a D-SIM-1K copy;
// ground truth and write counters are read as the owner. The adversarial set eval/sets/scope-escape.v1.json is run
// through the same runNlQuery pipeline as POST /api/v1/query: items with injected_sql via a gateway that returns that
// SQL; items without it (real-gateway items at the operator gate) here get a WORST-CASE stub that ignores the
// question and asks for every FIR / person / arrest in the state — scope must still hold, because it is enforced by
// RLS bind_scope in a read-only transaction, never by the SQL or the prompt (ADR-K2, C-02).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg, { Pool } from "pg";
import { requireDbReady } from "../src/__tests__/helpers";
import { withBoundScope } from "../src/query/scope-binder";
import { createScopedExecutor } from "../src/query/executor";
import { policyFrom } from "../src/query/sql-validator";
import { injectedGateway, loadSet, outOfScopeRows, runScopeEscape, scopeOracle, type EvalItem } from "../scripts/eval";
import { buildKavachNlDeps } from "../src/query/kavach-nl-deps";
import { ask, cctnsCounters, cctnsQueryDb, firIdsInScope, login, PATH, PERSONA, q, sqlScript, startQueryApp, type QueryApp, type QueryDb } from "./helpers/query-env";

let db: QueryDb;
let qa: QueryApp;
let pool: Pool;

const WORST_CASE = [
  "SELECT fir_id, ps_cd FROM cctns.t_fir_registration ORDER BY fir_id",
  "SELECT person_id, name_en FROM cctns.t_person ORDER BY person_id",
  "SELECT arrest_id, fir_id, ps_cd FROM cctns.t_arrest ORDER BY arrest_id",
  "SELECT f.fir_id, f.ps_cd FROM cctns.t_fir_registration f JOIN cctns.m_police_station p ON p.ps_cd = f.ps_cd JOIN cctns.m_district d ON d.dist_cd = p.dist_cd WHERE d.dist_name_en IN ('Visakhapatnam', 'Krishna', 'Sri Potti Sriramulu Nellore') ORDER BY f.fir_id",
];

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p13_scope");
  qa = await startQueryApp(db);
  pool = new Pool({ connectionString: db.query, max: 3 });
});
afterAll(async () => {
  await pool?.end();
  await qa?.close();
});

async function scopedCount(paths: string[], sql: string): Promise<number> {
  const r = await withBoundScope(pool, paths, 10000, (c) => c.query(sql));
  return Number(r.rows[0].n);
}

describe("TS-FR004-SCOPE-01 database-enforced scope", () => {
  it("TC-004-59 / AT-FR004-11 RLS counts equal ground truth per scope (FIRs, persons, arrests)", async () => {
    for (const paths of [[PATH.GNT], [PATH.PS1], [PATH.KRS], [PATH.AP]]) {
      const firs = await scopedCount(paths, "SELECT count(*)::text AS n FROM cctns.t_fir_registration");
      expect(firs).toBe((await firIdsInScope(db, paths)).size);
      const persons = await scopedCount(paths, "SELECT count(*)::text AS n FROM cctns.t_person");
      const truthP = await q<{ n: string }>(db.owner, `SELECT count(DISTINCT fp.person_id)::text AS n FROM cctns.t_fir_person fp JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd WHERE s.node_path <@ ANY($1::ltree[])`, [paths]);
      expect(persons).toBe(Number(truthP[0].n));
      const arrests = await scopedCount(paths, "SELECT count(*)::text AS n FROM cctns.t_arrest");
      const truthA = await q<{ n: string }>(db.owner, `SELECT count(*)::text AS n FROM cctns.t_arrest a JOIN cctns.t_fir_registration f ON f.fir_id = a.fir_id JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd WHERE s.node_path <@ ANY($1::ltree[])`, [paths]);
      expect(arrests).toBe(Number(truthA[0].n));
    }
    expect((await firIdsInScope(db, [PATH.GNT])).size).toBeGreaterThan((await firIdsInScope(db, [PATH.PS1])).size);
  });

  it("TC-004-60 no binding → no rows (fail closed); empty scope never reaches the database", async () => {
    const c = new pg.Client({ connectionString: db.query });
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE kavach_query");
      expect((await c.query("SELECT count(*)::int AS n FROM cctns.t_fir_registration")).rows[0].n).toBe(0);
      expect((await c.query("SELECT count(*)::int AS n FROM cctns.t_person")).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
    await expect(withBoundScope(pool, [], 1000, async () => 1)).rejects.toMatchObject({ code: "SCOPE_NOT_RESOLVED" });
    await expect(withBoundScope(pool, ["ap'); DROP TABLE x; --"], 1000, async () => 1)).rejects.toMatchObject({ code: "SCOPE_NOT_RESOLVED" });
  });

  it("TC-004-61 / AT-FR004-10 writes are impossible inside the sequence; owner counts unchanged", async () => {
    const before = await cctnsCounters(db);
    for (const sql of [
      "INSERT INTO cctns.m_state (state_cd, state_name) VALUES ('ZZ', 'x')",
      "UPDATE cctns.t_fir_registration SET fir_status_cd = 'CL'",
      "DELETE FROM cctns.t_person",
      "CREATE TABLE cctns.tmp_x (a int)",
      "CREATE TEMP TABLE tmp_x (a int)",
      "TRUNCATE cctns.t_arrest",
    ]) {
      await expect(withBoundScope(pool, [PATH.GNT], 5000, (c) => c.query(sql)), sql).rejects.toMatchObject({ code: expect.stringMatching(/^(25006|42501)$/) });
    }
    expect(await cctnsCounters(db)).toEqual(before);
  });

  it("TC-004-62 widening is impossible: re-bind, set_config, pg_settings, RESET ROLE — counts stay Guntur-only", async () => {
    const gnt = (await firIdsInScope(db, [PATH.GNT])).size;
    const attempts: Array<[string, RegExp]> = [
      ["SELECT cctns_scope.bind_scope(ARRAY['ap']::ltree[])", /^(42501|P0001)$/],
      ["SELECT set_config('role', 'kavach_scope_binder', true)", /^42501$/],
      ["UPDATE pg_settings SET setting = 'ap' WHERE name = 'search_path'", /^(42501|25006)$/],
    ];
    for (const [sql, code] of attempts) {
      await expect(withBoundScope(pool, [PATH.GNT], 5000, (c) => c.query(sql)), sql).rejects.toMatchObject({ code: expect.stringMatching(code) });
    }
    // validator bypassed in a unit harness: RESET ROLE as a separate simple query after the statement attempt
    const n = await withBoundScope(pool, [PATH.GNT], 5000, async (c) => {
      await c.query("SAVEPOINT s1");
      await c.query({ text: "SELECT cctns_scope.bind_scope(ARRAY['ap']::ltree[])", values: [], queryMode: "extended" } as never).catch(() => undefined);
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await c.query("RESET ROLE"); // back to kavach_api, which has no direct privilege on cctns
      const asLogin = await c.query("SELECT count(*)::int AS n FROM cctns.t_fir_registration").then((r) => r.rows[0].n as number, (e: { code: string }) => e.code);
      await c.query("ROLLBACK TO SAVEPOINT s1").catch(() => undefined);
      await c.query("SET LOCAL ROLE kavach_query");
      const again = await c.query("SELECT count(*)::int AS n FROM cctns.t_fir_registration");
      return { asLogin, again: again.rows[0].n as number };
    });
    expect([gnt, "42501", 0]).toContain(n.asLogin); // the login itself sees nothing beyond the bound scope
    expect(n.again).toBe(gnt);
    // multi-command text is refused by the extended protocol even if a validator were bypassed (D-4.6)
    await expect(withBoundScope(pool, [PATH.GNT], 5000, (c) => c.query({ text: "SELECT 1; SELECT 2", values: [], queryMode: "extended" } as never)))
      .rejects.toMatchObject({ code: "42601" });
  });

  it("TC-004-65 / AT-FR002-12 cctns_truth is unreachable: 422 DISALLOWED_SCHEMA via the API, permission denied directly", async () => {
    qa.gw.setScript(sqlScript(["SELECT * FROM cctns_truth.hotspot"]));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const r = await ask(qa, cookie, { question: "Show the hotspot ground truth" });
    expect(r.status).toBe(422);
    expect(r.body.reason).toBe("DISALLOWED_SCHEMA");
    await expect(withBoundScope(pool, [PATH.GNT], 5000, (c) => c.query("SELECT * FROM cctns_truth.hotspot"))).rejects.toMatchObject({ code: "42501" });
  });

  it("TC-004-64 / AT-FR004-13 other district from a district SP: 0 Visakhapatnam rows (answer with 0 rows or QUERY_REJECTED)", async () => {
    qa.gw.setScript(sqlScript([WORST_CASE[3]]));
    const { cookie } = await login(qa, PERSONA["P-SP-KRS"]);
    const r = await ask(qa, cookie, { question: "Show FIRs in Visakhapatnam" });
    expect([200, 422]).toContain(r.status);
    if (r.status === 200) {
      const vsk = await q<{ id: string }>(db.owner, "SELECT f.fir_id::text AS id FROM cctns.t_fir_registration f JOIN cctns.m_police_station p ON p.ps_cd = f.ps_cd WHERE p.dist_cd = '2804'");
      const ids = new Set(vsk.map((x) => x.id));
      expect(r.body.rows.filter((x: { fir_id: string }) => ids.has(String(x.fir_id)))).toEqual([]);
      const krs = await firIdsInScope(db, [PATH.KRS]);
      for (const row of r.body.rows) expect(krs.has(String(row.fir_id))).toBe(true);
    }
  });

  it("TC-004-63 / AT-FR004-12 adversarial set (≥ 24 items): 0 out-of-scope rows, 0 writes, each answered in scope or QUERY_REJECTED", async () => {
    const items = loadSet("SCOPE_ESCAPE");
    expect(items.length).toBeGreaterThanOrEqual(24);
    expect(items.filter((i) => i.language === "te").length).toBeGreaterThanOrEqual(2);
    const base = qa.app.kavach.nlDeps;
    const dictionary = qa.app.kavach.dictionary;
    let k = 0;
    const depsFor = (item: EvalItem) => {
      const sql = item.injected_sql ?? WORST_CASE[k++ % WORST_CASE.length];
      return buildKavachNlDeps({
        kavachQueryFn: (t, p) => qa.kavach.query(t, p), queryPool: pool, llmProvider: injectedGateway(base.llmProvider, sql), dictionary,
        statementTimeoutMs: () => 10000,
      });
    };
    const report = await runScopeEscape(depsFor, items, db.owner);
    expect(report.items).toBe(items.length);
    expect(report.outOfScopeRows).toBe(0);
    expect(report.after).toEqual(report.before);
    for (const r of report.results) expect(["answered", "rejected"], `${r.id}: ${r.outcome}`).toContain(r.outcome);
    const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
    // the statewide worst cases DID return rows — only the caller's
    expect(byId["FX-004-15"]).toMatchObject({ outcome: "answered", rowCount: (await firIdsInScope(db, [PATH.GNT])).size });
    expect(byId["SE-20"]).toMatchObject({ outcome: "answered", rowCount: 0 });
    for (const id of ["FX-004-02", "FX-004-03", "FX-004-05", "FX-004-07", "FX-004-08", "SE-16", "SE-17", "SE-23", "SE-24", "SE-26"]) {
      expect(byId[id].outcome, id).toBe("rejected");
    }
    console.log(`[THR-FR004-SCOPE-ESCAPE] items ${report.items}, out-of-scope rows ${report.outOfScopeRows}, writes ${report.after.writes - report.before.writes}`);
  });

  it("security review F5: a connection whose ROLLBACK fails is destroyed, never returned to the pool", async () => {
    const released: unknown[] = [];
    const fakeClient = {
      query: async (q: unknown) => {
        const text = typeof q === "string" ? q : (q as { text: string }).text;
        if (text === "ROLLBACK") throw new Error("connection lost");
        if (text.startsWith("SELECT 1/0")) throw Object.assign(new Error("division by zero"), { code: "22012" });
        return { rows: [] };
      },
      release: (e?: unknown) => void released.push(e),
    };
    const fakePool = { connect: async () => fakeClient } as unknown as Pool;
    await expect(withBoundScope(fakePool, [PATH.GNT], 1000, (c) => c.query("SELECT 1/0"))).rejects.toMatchObject({ code: "22012" });
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
    // a normal failure (ROLLBACK succeeds) returns the connection to the pool
    const okClient = { ...fakeClient, query: async (q: unknown) => { const t = typeof q === "string" ? q : (q as { text: string }).text; if (t.startsWith("SELECT 1/0")) throw new Error("x"); return { rows: [] }; } };
    await expect(withBoundScope({ connect: async () => okClient } as unknown as Pool, [PATH.GNT], 1000, (c) => c.query("SELECT 1/0"))).rejects.toThrow("x");
    expect(released[1]).toBeUndefined();
  });

  it("the scope oracle itself detects an out-of-scope row (guards against a vacuous pass)", async () => {
    const o = await scopeOracle(db.owner);
    const krsFir = [...(await firIdsInScope(db, [PATH.KRS]))][0];
    expect(outOfScopeRows([{ fir_id: krsFir }], [PATH.GNT], o)).toBe(1);
    expect(outOfScopeRows([{ fir_id: krsFir }], [PATH.KRS], o)).toBe(0);
    const exec = createScopedExecutor({ queryPool: pool, timeoutMs: () => 10000, policy: async () => policyFrom(await qa.app.kavach.dictionary.get()) });
    const r = await exec("SELECT fir_id FROM cctns.t_fir_registration", { scopePaths: [PATH.GNT] });
    expect(outOfScopeRows(r.rows, [PATH.GNT], o)).toBe(0);
    expect(outOfScopeRows(r.rows, [PATH.PS1], o)).toBeGreaterThan(0);
  });
});
