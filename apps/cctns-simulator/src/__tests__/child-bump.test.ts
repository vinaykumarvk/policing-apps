/**
 * F-011 child-table bump + DB invariants — FR-002-tests TC-011..TC-016, TC-018, TC-027, TC-033, TC-034 and the
 * SQL invariant queries (TS-FR002-DB-01 companion). Writes run as cctns_sim_api (cctns_writer) unless stated.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { runInject } from "../../scripts/inject";
import { verhoeffValid } from "../generator/verhoeff";
import { DbUrls, freshDb, q, withClient } from "./helpers";

const APP = path.resolve(__dirname, "../..");
let db: DbUrls;
let psCd = "";
let personId = 0;

async function newFir(c: import("pg").Client, reg: string): Promise<number> {
  const r = await c.query(
    "INSERT INTO cctns.t_fir_registration (fir_reg_num, ps_cd, fir_reg_dt, complainant_id) VALUES ($1, $2, now() AT TIME ZONE 'Asia/Kolkata', $3) RETURNING fir_id",
    [reg, psCd, personId],
  );
  return Number(r.rows[0].fir_id);
}
const version = async (fir: number) => Number((await q(db.migrator, "SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [fir]))[0].record_version);
const outbox = async (fir: number) => q(db.migrator, "SELECT record_version, change_type FROM cctns_outbox.fir_change WHERE fir_id = $1 ORDER BY change_seq", [fir]);

beforeAll(async () => {
  db = await freshDb("childbump", { load1k: true });
  psCd = (await q(db.migrator, "SELECT ps_cd FROM cctns.m_police_station ORDER BY ps_cd LIMIT 1"))[0].ps_cd;
  personId = Number((await q(db.migrator, "SELECT min(person_id) AS p FROM cctns.t_person"))[0].p);
});

describe("dictionary, scope and identifiers", () => {
  it("TC-015 every cctns column has a comment (CAV-B10): invariant query returns 0 rows", async () => {
    const rows = await q(
      db.migrator,
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN pg_class t ON t.relname = c.table_name JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = c.table_schema
         LEFT JOIN pg_description d ON d.objoid = t.oid AND d.objsubid = c.ordinal_position
        WHERE c.table_schema = 'cctns' AND d.description IS NULL`,
    );
    expect(rows).toEqual([]);
  });

  it("TC-016 data dictionary regenerates: `dictionary -- --check` exits 0 against this database", () => {
    const r = spawnSync("npx", ["tsx", "scripts/data-dictionary.ts", "--check"], { cwd: APP, encoding: "utf8", env: { ...process.env, CCTNS_SIM_MIGRATOR_DATABASE_URL: db.migrator, DATABASE_SSL: "false" } });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const md = readFileSync(path.join(APP, "docs/data-dictionary.md"), "utf8");
    expect(md).toContain("T_FIR_REGISTRATION");
  });

  it("TC-018 every m_police_station has a station_scope row whose node_path equals the hierarchy file path", async () => {
    const h = JSON.parse(readFileSync(path.join(APP, "data/ap-hierarchy.json"), "utf8"));
    const want = new Map<string, string>(h.nodes.filter((n: any) => n.level === "POLICE_STATION").map((n: any) => [n.cctns_ps_cd, n.path]));
    const rows = await q(db.migrator, "SELECT s.ps_cd, sc.node_path::text AS p FROM cctns.m_police_station s LEFT JOIN cctns_scope.station_scope sc USING (ps_cd)");
    expect(rows.length).toBe(want.size);
    for (const r of rows) expect(r.p, r.ps_cd).toBe(want.get(r.ps_cd));
  });

  it("TC-027 no real identifiers: 0 mobiles outside the 5-series, 0 Verhoeff-valid uid_no (AT-FR002-09 at 1k)", async () => {
    expect(await q(db.migrator, "SELECT person_id FROM cctns.t_person WHERE mobile_no IS NOT NULL AND mobile_no !~ '^5[0-9]{9}$'")).toEqual([]);
    const uids = await q(db.migrator, "SELECT uid_no FROM cctns.t_person WHERE uid_no IS NOT NULL");
    expect(uids.length).toBeGreaterThan(0);
    expect(uids.filter((u) => verhoeffValid(u.uid_no))).toEqual([]);
  });

  it("TC-034 BNS sections only from 2024-07-01, IPC only before", async () => {
    const rows = await q(
      db.migrator,
      `SELECT f.fir_id FROM cctns.t_fir_registration f JOIN cctns.t_fir_act_section s USING (fir_id)
        WHERE (f.fir_reg_dt >= '2024-07-01' AND s.act_cd = 'IPC1860') OR (f.fir_reg_dt < '2024-07-01' AND s.act_cd IN ('BNS2023','BNSS2023'))`,
    );
    expect(rows).toEqual([]);
  });

  it("SQL invariants of FR-002-tests on the loaded data (each returns 0 rows)", async () => {
    const inv = [
      "SELECT fir_id FROM cctns.t_fir_registration WHERE occ_geo_prec_cd = 'O' AND (occ_lat IS NULL OR occ_long IS NULL)",
      "SELECT fir_id FROM cctns.t_fir_registration WHERE occ_geo_prec_cd <> 'O' AND (occ_lat IS NOT NULL OR occ_long IS NOT NULL)",
      "SELECT f.fir_id FROM cctns.t_fir_registration f LEFT JOIN cctns.t_crime_details c USING (fir_id) WHERE c.fir_id IS NULL",
      "SELECT fir_id FROM cctns.t_fir_registration WHERE fir_reg_num !~ ('^' || ps_cd || '/[0-9]{4}/[0-9]{5}$')",
      "SELECT f.fir_id FROM cctns.t_fir_registration f WHERE fir_status_cd = 'CS' AND NOT EXISTS (SELECT 1 FROM cctns.t_final_report r WHERE r.fir_id=f.fir_id AND r.report_type_cd='CS')",
      "SELECT f.fir_id FROM cctns.t_fir_registration f LEFT JOIN cctns_outbox.fir_change o ON o.fir_id=f.fir_id AND o.record_version=1 WHERE o.fir_id IS NULL",
    ];
    for (const sql of inv) expect(await q(db.migrator, sql), sql).toEqual([]);
  });
});

describe("child-table writes bump the FIR (F-011, D-9)", () => {
  it("TC-011 as cctns_sim_api: insert FIR (v1), then t_arrest in a new txn -> v2; outbox has v1 INSERT, v2 UPDATE", async () => {
    const fir = await withClient(db.api, (c) => newFir(c, `${psCd}/2026/90011`));
    await withClient(db.api, (c) => c.query("INSERT INTO cctns.t_arrest (fir_id, person_id, arrest_type_cd, arrest_dt, ps_cd) VALUES ($1, $2, 'ARR', now(), $3)", [fir, personId, psCd]));
    expect(await version(fir)).toBe(2);
    expect(await outbox(fir)).toEqual([
      { record_version: 1, change_type: "INSERT" },
      { record_version: 2, change_type: "UPDATE" },
    ]);
  });

  it("TC-012 t_appeal for an existing disposal bumps that disposal's FIR by one, one new outbox row", async () => {
    const fir = await withClient(db.api, (c) => newFir(c, `${psCd}/2026/90012`));
    const court = `${psCd.slice(0, 4)}C02`;
    const disp = await withClient(db.api, async (c) =>
      Number((await c.query("INSERT INTO cctns.t_court_disposal (fir_id, court_cd, disposal_dt, result_cd) VALUES ($1, $2, now(), 'CONV') RETURNING disposal_id", [fir, court])).rows[0].disposal_id),
    );
    const v = await version(fir);
    const n = (await outbox(fir)).length;
    await withClient(db.api, (c) => c.query("INSERT INTO cctns.t_appeal (disposal_id, appeal_dt, appellate_court, result_cd) VALUES ($1, now(), $2, 'PEND')", [disp, `${psCd.slice(0, 4)}C01`]));
    expect(await version(fir)).toBe(v + 1);
    expect((await outbox(fir)).length).toBe(n + 1);
  });

  it("TC-013 with SET LOCAL cctns.bulk_load='on' as the owner: FIR + 3 children -> record_version 1, exactly 1 outbox row", async () => {
    const fir = await withClient(db.migrator, async (c) => {
      await c.query("BEGIN");
      await c.query("SET LOCAL cctns.bulk_load = 'on'");
      const id = await newFir(c, `${psCd}/2026/90013`);
      await c.query("INSERT INTO cctns.t_crime_details (fir_id, crime_head_cd) VALUES ($1, 'PRP_THF')", [id]);
      await c.query("INSERT INTO cctns.t_fir_act_section (fir_id, act_cd, section_cd) VALUES ($1, 'BNS2023', '303(2)')", [id]);
      await c.query("INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'COMP')", [id, personId]);
      await c.query("COMMIT");
      return id;
    });
    expect(await version(fir)).toBe(1);
    expect(await outbox(fir)).toHaveLength(1);
  });

  it("TC-014 a rolled-back child insert changes neither the version nor the outbox", async () => {
    const fir = await withClient(db.api, (c) => newFir(c, `${psCd}/2026/90014`));
    const before = await outbox(fir);
    await withClient(db.api, async (c) => {
      await c.query("BEGIN");
      await c.query("INSERT INTO cctns.t_arrest (fir_id, person_id, arrest_type_cd, arrest_dt, ps_cd) VALUES ($1, $2, 'ARR', now(), $3)", [fir, personId, psCd]);
      await c.query("ROLLBACK");
    });
    expect(await version(fir)).toBe(1);
    expect(await outbox(fir)).toEqual(before);
  });
});

describe("live injector (FR-002 §5.13)", () => {
  it("TC-033 commit/rollback: every COMMITTED line has an outbox row; no ROLLED_BACK reg number exists; outbox only for committed FIRs", async () => {
    const lines: string[] = [];
    const maxSeq = Number((await q(db.migrator, "SELECT COALESCE(max(change_seq),0) AS m FROM cctns_outbox.fir_change"))[0].m);
    await runInject(db.api, { count: 20, perMinute: 600, updateRatio: 0.2, rollbackRatio: 0.25, seed: 7 }, (l) => lines.push(l));
    const committed = lines.filter((l) => l.startsWith("COMMITTED")).map((l) => l.split(" ").slice(1).map(Number));
    const rolled = lines.filter((l) => l.startsWith("ROLLED_BACK")).map((l) => l.split(" ")[1]);
    expect(committed.length + rolled.length).toBe(20);
    expect(rolled.length).toBeGreaterThan(0);
    for (const [fir, v] of committed) expect((await q(db.migrator, "SELECT 1 FROM cctns_outbox.fir_change WHERE fir_id = $1 AND record_version = $2", [fir, v])).length, `${fir}:${v}`).toBe(1);
    expect((await q(db.migrator, "SELECT fir_id FROM cctns.t_fir_registration WHERE fir_reg_num = ANY($1::text[])", [rolled])).length).toBe(0);
    const newRows = await q(db.migrator, "SELECT DISTINCT fir_id FROM cctns_outbox.fir_change WHERE change_seq > $1", [maxSeq]);
    const committedIds = new Set(committed.map((c) => c[0]));
    expect(newRows.filter((r) => !committedIds.has(Number(r.fir_id)))).toEqual([]);
  });
});
