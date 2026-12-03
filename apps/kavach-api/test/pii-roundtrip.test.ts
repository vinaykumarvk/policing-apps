// TS-FR004-INT-01 — PII never leaves the process unmasked (lld/FR-004-tests.md TC-004-45, TC-004-46; AT-FR004-23,
// BR-G2, AMB-22, PPB-001). D-PII-CANARY: canary persons are inserted (as the owner, throwaway DB copy) on a Guntur FIR;
// every outbound provider payload recorded by the scripted gateway is searched for every canary value.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireDbReady } from "../src/__tests__/helpers";
import { ask, cctnsQueryDb, login, PERSONA, q, startQueryApp, type GatewayCall, type QueryApp, type QueryDb, type Reply } from "./helpers/query-env";

const CANARY = {
  nameEn: "Zorvath Quillane",
  nameTe: "జోర్వత్ క్విల్లేన్",
  relative: "Merkos Quillane",
  mobile: "9876543210",
  uid: "234567890123",
  address: "H.No 4-12, Gandhi Nagar, Guntur",
  email: "zorvath.q@example.test",
} as const;
const CANARY_VALUES = [CANARY.nameEn, CANARY.nameTe, CANARY.relative, CANARY.mobile, CANARY.uid, "Gandhi Nagar", CANARY.email, "Zorvath", "Quillane"];

let db: QueryDb;
let qa: QueryApp;
let firNum = "";

/** NL_TO_SQL → `sql`; ANSWER_RATIONALE → an answer quoting the first PERSON placeholder it was given. */
function script(sql: string) {
  return (call: GatewayCall): Reply => {
    if (call.useCase === "NL_TO_SQL") return { json: { sql, tables: [], assumptions: [] } };
    const ph = /\[PERSON_\d+\]/.exec(call.user)?.[0] ?? "nobody";
    return { json: { answer: `The accused is ${ph}.`, rationale: `Rows list ${ph} as accused.`, language: "en" } };
  };
}

beforeAll(async () => {
  requireDbReady();
  db = await cctnsQueryDb("p13_pii");
  const fir = (await q<{ fir_id: string; fir_reg_num: string }>(db.owner, "SELECT fir_id::text, fir_reg_num FROM cctns.t_fir_registration WHERE ps_cd = '28140014' ORDER BY fir_id LIMIT 1"))[0];
  firNum = fir.fir_reg_num;
  const p = await q<{ person_id: string }>(
    db.owner,
    `INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, relative_name, address_text, dist_cd, mobile_no, uid_no)
     VALUES ($1, $2, 'M', 34, $3, $4, '2814', $5, $6) RETURNING person_id::text`,
    [CANARY.nameEn, CANARY.nameTe, CANARY.relative, CANARY.address, CANARY.mobile, CANARY.uid],
  );
  await q(db.owner, "INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'ACC')", [fir.fir_id, p[0].person_id]);
  await q(db.owner, "UPDATE cctns.t_fir_registration SET brief_facts = $2 WHERE fir_id = $1", [fir.fir_id, `Complaint mailed from ${CANARY.email} about the accused.`]);
  qa = await startQueryApp(db);
});
afterAll(async () => {
  await qa?.close();
});

function assertNoCanary(calls: GatewayCall[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) for (const v of CANARY_VALUES) expect(c.raw, `${c.useCase} payload leaked "${v}"`).not.toContain(v);
}

describe("AT-FR004-23 PII masking round trip", () => {
  it("TC-004-45 / TC-004-46 canary phone + English and Telugu names: masked in every payload, SQL gets the real phone, caller sees the name, log stays masked", async () => {
    const sql = "SELECT p.name_en, p.name_te, p.relative_name, p.mobile_no, p.uid_no, p.address_text, f.fir_reg_num, f.brief_facts FROM cctns.t_person p JOIN cctns.t_fir_person fp ON fp.person_id = p.person_id JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id WHERE p.mobile_no = '[PHONE_1]' ORDER BY f.fir_reg_num";
    qa.gw.setScript(script(sql));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: `FIRs where accused ${CANARY.nameEn} (also ${CANARY.nameTe}) with phone ${CANARY.mobile} is named` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const calls = qa.gw.calls.slice(n0);
    assertNoCanary(calls);
    const gen = calls.find((c) => c.useCase === "NL_TO_SQL")!;
    expect(gen.user).toMatch(/\[PHONE_\d+\]/);
    expect(gen.user).toMatch(/\[PERSON_\d+\]/);
    // TC-004-46: placeholder substituted with the real value before validation → rows found
    expect(r.body.sql).toContain(`'${CANARY.mobile}'`);
    expect(r.body.rows.length).toBeGreaterThan(0);
    expect(r.body.rows[0].name_en).toBe(CANARY.nameEn); // HTTP rows are the caller's own (RLS-scoped) rows
    const rat = calls.find((c) => c.useCase === "ANSWER_RATIONALE")!;
    expect(rat.user).toContain("[PHONE_1]"); // the SQL shown to the LLM is masked again
    expect(r.body.answer).toContain(CANARY.nameEn); // unmasked for the caller (in scope)
    const log = (await qa.kavach.query("SELECT answer, rationale, rows_sample, question FROM kavach.query_log WHERE query_id = $1", [r.body.queryId])).rows[0];
    const stored = JSON.stringify([log.answer, log.rationale, log.rows_sample]);
    for (const v of CANARY_VALUES) expect(stored, `query_log stored "${v}"`).not.toContain(v);
    expect(log.answer).toMatch(/\[PERSON_\d+\]/);
    // the prediction log holds masked output only
    const pred = await qa.kavach.query("SELECT prediction::text AS p, prompt_version, input_sha256 FROM model_prediction_log WHERE entity_id = $1", [r.body.queryId]);
    expect(pred.rows.map((x) => x.prompt_version).sort()).toEqual(["ANSWER_RATIONALE@1", "NL_TO_SQL@1"]);
    for (const row of pred.rows) {
      expect(row.input_sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const v of CANARY_VALUES) expect(row.p).not.toContain(v);
    }
  });

  it("TC-004-45 second step: 'list accused in FIR <canary FIR>' — rows with the canary person never reach the provider", async () => {
    const sql = `SELECT p.name_en, p.name_te, p.mobile_no, p.uid_no, p.address_text FROM cctns.t_person p JOIN cctns.t_fir_person fp ON fp.person_id = p.person_id JOIN cctns.t_fir_registration f ON f.fir_id = fp.fir_id WHERE f.fir_reg_num = '${firNum}' AND fp.role_cd = 'ACC' ORDER BY p.name_en`;
    qa.gw.setScript(script(sql));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: `List accused in FIR ${firNum}` });
    expect(r.status).toBe(200);
    expect(r.body.rows.map((x: { name_en: string }) => x.name_en)).toContain(CANARY.nameEn);
    assertNoCanary(qa.gw.calls.slice(n0));
  });

  it("security review F2: aliased, computed, aggregated and CTE-derived PII columns are masked before ANSWER_RATIONALE", async () => {
    const sqls = [
      "SELECT p.name_te AS who, p.address_text AS loc, upper(p.name_en) AS shout, p.mobile_no AS m FROM cctns.t_person p WHERE p.uid_no = '234567890123'",
      "SELECT string_agg(p.name_en, ', ') AS names, array_agg(p.name_te) AS te_names, count(p.name_en) AS n FROM cctns.t_person p WHERE p.dist_cd = '2814'",
      "WITH x AS (SELECT name_en AS nm, relative_name AS rel FROM cctns.t_person) SELECT concat(nm, ' / ', rel) AS label FROM x ORDER BY 1",
    ];
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    for (const sql of sqls) {
      qa.gw.setScript(script(sql));
      const n0 = qa.gw.calls.length;
      const r = await ask(qa, cookie, { question: "List the people in my district" });
      expect(r.status, `${sql}: ${JSON.stringify(r.body)}`).toBe(200);
      expect(JSON.stringify(r.body.rows)).toMatch(/zorvath/i); // the caller sees their own rows
      assertNoCanary(qa.gw.calls.slice(n0));
    }
  });

  it("security review F3: a data-exception error never carries a row value into the repair prompt", async () => {
    qa.gw.setScript(script(""));
    let n = 0;
    qa.gw.setScript((call) => {
      if (call.useCase === "NL_TO_SQL") {
        n += 1;
        const sql = n === 1 ? "SELECT name_te::int AS v FROM cctns.t_person WHERE uid_no = '234567890123'" : "SELECT count(*) AS count FROM cctns.t_person";
        return { json: { sql, tables: [], assumptions: [] } };
      }
      return { json: { answer: "ok", rationale: "ok", language: "en" } };
    });
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: "Convert the names to numbers" });
    expect(r.status).toBe(200);
    const gens = qa.gw.calls.slice(n0).filter((c) => c.useCase === "NL_TO_SQL");
    expect(gens).toHaveLength(2);
    expect(gens[1].user).toContain("ERROR: 22P02");
    assertNoCanary(qa.gw.calls.slice(n0));
  });

  it("a Telugu canary name typed WITHOUT a cue is still masked when the person is in the caller's scope (known-name lookup)", async () => {
    qa.gw.setScript(script("SELECT count(*) AS count FROM cctns.t_fir_registration"));
    const { cookie } = await login(qa, PERSONA["P-AN-GNT"]);
    const n0 = qa.gw.calls.length;
    const r = await ask(qa, cookie, { question: `${CANARY.nameTe} కేసులు ఎన్ని` });
    expect(r.status).toBe(200);
    assertNoCanary(qa.gw.calls.slice(n0));
  });
});
