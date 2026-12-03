// TS-FR004-INT-01 — live data dictionary (lld/FR-004-tests.md TC-004-29, -30, -32, -33; AT-FR004-15, AT-FR007-05).
// cctns_sim D-SIM-1K copy in the throwaway test container, discovered as the real non-superuser login kavach_api.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createDictionaryService, discover, renderDictionary, columnHintsFor } from "../src/query/dictionary";
import { discoverSchema } from "../scripts/discover-schema";
import { ask, cctnsQueryDb, login, PERSONA, q, sqlScript, startQueryApp, type QueryDb } from "./helpers/query-env";
import { requireDbReady } from "../src/__tests__/helpers";

let db: QueryDb;
let pool: Pool;

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p13_dict");
  pool = new Pool({ connectionString: db.query, max: 2 });
});
afterAll(async () => {
  await pool?.end();
});

describe("TS-FR004-INT-01 data dictionary", () => {
  it("TC-004-29 discovery = kavach_query's view of cctns_sim", async () => {
    const svc = createDictionaryService({ queryPool: pool, ttlSeconds: 600 });
    const d = await svc.get();
    expect(svc.state().state).toBe("ready");
    expect(d.schemas).toEqual(["cctns"]);
    expect(d.tables).toHaveLength(17);
    expect(d.tables.filter((t) => t.isMaster).map((t) => t.name).sort()).toEqual(
      ["m_act", "m_court", "m_crime_head", "m_district", "m_police_station", "m_section", "m_state"],
    );
    expect(d.tables.every((t) => t.schema === "cctns")).toBe(true);
    for (const forbidden of ["cctns_truth", "cctns_scope", "cctns_outbox", "cctns_api"]) expect(d.tables.some((t) => t.schema === forbidden)).toBe(false);
    const fir = d.tables.find((t) => t.qualified === "cctns.t_fir_registration")!;
    expect(fir.rlsEnabled).toBe(true);
    expect(fir.columns.find((c) => c.name === "fir_status_cd")!.checkValues).toEqual(["UI", "CS", "FR", "CL"]);
    expect(fir.codeRows).toBeUndefined(); // transactional tables never contribute rows
    expect(d.tables.find((t) => t.name === "m_crime_head")!.codeRows!.length).toBeGreaterThan(0);
    expect(d.tables.find((t) => t.name === "m_police_station")!.codeRows).toBeUndefined(); // > 300 rows
    const text = renderDictionary(d, { language: "en" });
    expect(text).toContain("DATA DICTIONARY (schemas: cctns)");
    expect(text).toContain("MASTER cctns.m_crime_head");
    expect(text).toMatch(/ps_cd varchar\(12\) NOT NULL.*FK → cctns\.m_police_station\(ps_cd\)/);
    expect(text).not.toMatch(/cctns_truth|cctns_scope|txn_scope/);
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.allowTerms).toContain("guntur");
    expect(d.allowTerms).toContain("గుంటూరు");
  });

  it("TC-004-33 PII hints: t_person name/address/mobile/uid; none on masters", async () => {
    const { tables } = await discover(pool);
    const person = tables.find((t) => t.qualified === "cctns.t_person")!;
    const hint = (c: string) => person.columns.find((x) => x.name === c)!.piiHint;
    expect([hint("name_en"), hint("name_te"), hint("relative_name"), hint("address_text"), hint("mobile_no"), hint("uid_no")]).toEqual(
      ["PERSON_NAME", "PERSON_NAME", "PERSON_NAME", "ADDRESS", "PHONE", "AADHAAR"],
    );
    for (const t of tables.filter((x) => x.isMaster)) expect(t.columns.filter((c) => c.piiHint)).toEqual([]);
    const svc = createDictionaryService({ queryPool: pool, ttlSeconds: 600 });
    const d = await svc.get();
    // an alias like accused_name is hinted; a master column like ps_name_en is not
    expect(columnHintsFor(d, ["cctns.t_person", "cctns.m_police_station"], ["accused_name", "ps_name_en", "mobile_no"])).toMatchObject({
      name_en: "PERSON_NAME", accused_name: "PERSON_NAME", mobile_no: "PHONE",
    });
    expect(columnHintsFor(d, ["cctns.m_police_station"], ["ps_name_en"]).ps_name_en).toBeUndefined();
  });

  it("TC-004-30 / AT-FR004-15 a new column appears with no code change and is used by a query", async () => {
    const db2 = await cctnsQueryDb("p13_dict_col");
    await q(db2.owner, "ALTER TABLE cctns.t_fir_registration ADD COLUMN test_beat_cd varchar(10)");
    await q(db2.owner, "COMMENT ON COLUMN cctns.t_fir_registration.test_beat_cd IS 'Beat code of the registering officer (test column).'");
    await q(db2.owner, "UPDATE cctns.t_fir_registration SET test_beat_cd = 'B' || (fir_id % 3)::text");
    await q(db2.owner, "GRANT SELECT ON cctns.t_fir_registration TO kavach_query");
    const qa = await startQueryApp(db2, { script: sqlScript(["SELECT test_beat_cd, count(*) AS count FROM cctns.t_fir_registration GROUP BY test_beat_cd ORDER BY test_beat_cd"]) });
    try {
      const text = renderDictionary(await qa.app.kavach.dictionary.get(), { language: "en" });
      expect(text).toContain("test_beat_cd varchar(10) — Beat code of the registering officer (test column).");
      const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
      const r = await ask(qa, cookie, { question: "FIRs per beat code" });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.rows.map((x: Record<string, unknown>) => x.test_beat_cd)).toEqual(["B0", "B1", "B2"]);
      // the NL_TO_SQL payload carried the new column
      expect(qa.gw.calls.find((c) => c.useCase === "NL_TO_SQL")!.user).toContain("test_beat_cd");
    } finally {
      await qa.close();
    }
  });

  it("TC-004-32 fail closed: no RLS anywhere → failed, /ready 503, POST 500 with 0 gateway calls, discover-schema exit 2", async () => {
    const db3 = await cctnsQueryDb("p13_dict_norls");
    const t = await q<{ t: string }>(db3.owner, "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'cctns' AND rowsecurity");
    for (const { t: name } of t) await q(db3.owner, `ALTER TABLE cctns.${name} DISABLE ROW LEVEL SECURITY`); // scratch DB only
    const qa = await startQueryApp(db3);
    try {
      expect(qa.app.kavach.dictionary.state()).toMatchObject({ state: "failed", problems: ["no row-level security on any discovered table"] });
      const ready = await qa.app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json().checks.dictionary).toBe("down");
      const { cookie, userId } = await login(qa, PERSONA["P-AN-GNT"]);
      const r = await ask(qa, cookie, { question: "How many FIRs in Guntur?" });
      expect(r.status).toBe(500);
      expect(r.body.error).toBe("INTERNAL_ERROR");
      expect(qa.gw.calls).toHaveLength(0);
      const log = await qa.kavach.query("SELECT outcome, reject_reason, prompt_version, model FROM kavach.query_log WHERE user_id = $1", [userId]);
      expect(log.rows).toEqual([{ outcome: "ERROR", reject_reason: "dictionary: no row-level security on any discovered table", prompt_version: "none", model: "none" }]);
      const p3 = new Pool({ connectionString: db3.query, max: 1 });
      try {
        const { report, exitCode } = await discoverSchema(p3);
        expect(exitCode).toBe(2);
        expect(report.problems).toContain("no row-level security on any discovered table");
      } finally {
        await p3.end();
      }
    } finally {
      await qa.close();
    }
  });

  it("discover-schema exits 0 on the healthy simulator", async () => {
    const { report, exitCode } = await discoverSchema(pool);
    expect(exitCode).toBe(0);
    expect(report.tables).toHaveLength(17);
  });
});
