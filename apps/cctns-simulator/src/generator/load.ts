/**
 * Bulk load (LLD FR-002 §5.10, D-8) and the canonical database dump (§5.11).
 * One transaction per profile as the owner (CCTNS_SIM_MIGRATOR_DATABASE_URL), `SET LOCAL cctns.bulk_load = 'on'`
 * (child-bump trigger skipped; trg_fir_change still writes one INSERT outbox row per FIR), 5 000-row unnest batches.
 */
import type pg from "pg";
import type { GenResult } from "./index";
import { ID_BASE, Table, masterTables, stationScopeRows } from "./records";

export const BATCH = 5000;

export class RunExistsError extends Error {}

const castOf = (t: string) => (t === "char" ? "bpchar" : t);

export async function insertTable(client: pg.PoolClient | pg.Client, t: Table, conflict = ""): Promise<void> {
  const cols = t.columns.map((c) => `"${c}"`).join(", ");
  const sel = t.columns.map((c, i) => `u.c${i}::${castOf(t.types[i])}`).join(", ");
  const unnest = t.columns.map((_, i) => `$${i + 1}::text[]`).join(", ");
  const alias = t.columns.map((_, i) => `c${i}`).join(", ");
  const sql = `INSERT INTO ${t.schema}.${t.name} (${cols}) SELECT ${sel} FROM unnest(${unnest}) AS u(${alias}) ${conflict}`;
  for (let i = 0; i < t.rows.length; i += BATCH) {
    const chunk = t.rows.slice(i, i + BATCH);
    const arrays = t.columns.map((_, c) => chunk.map((r) => r[c]));
    await client.query(sql, arrays);
  }
}

/** §5.3 step 1: idempotent masters + station scope. Top-level crime heads go in before leaves (FK parent_cd). */
export async function upsertMasters(client: pg.PoolClient | pg.Client, res: Pick<GenResult, "ctx">): Promise<void> {
  for (const t of masterTables(res.ctx)) {
    if (t.name === "m_crime_head") {
      const tops = { ...t, rows: t.rows.filter((r) => r[3] === null) };
      const leaves = { ...t, rows: t.rows.filter((r) => r[3] !== null) };
      await insertTable(client, tops, "ON CONFLICT DO NOTHING");
      await insertTable(client, leaves, "ON CONFLICT DO NOTHING");
    } else await insertTable(client, t, "ON CONFLICT DO NOTHING");
  }
  const scope = stationScopeRows(res.ctx);
  await client.query(
    `INSERT INTO cctns_scope.station_scope (ps_cd, node_path) SELECT u.a, u.b::ltree FROM unnest($1::text[], $2::text[]) AS u(a, b)
     ON CONFLICT (ps_cd) DO UPDATE SET node_path = EXCLUDED.node_path`,
    [scope.map((r) => r[0]), scope.map((r) => r[1])],
  );
}

const SEQS: [string, string, string][] = [
  ["cctns.t_person_person_id_seq", "cctns.t_person", "person_id"],
  ["cctns.t_fir_registration_fir_id_seq", "cctns.t_fir_registration", "fir_id"],
  ["cctns.t_arrest_arrest_id_seq", "cctns.t_arrest", "arrest_id"],
  ["cctns.t_property_seizure_seizure_id_seq", "cctns.t_property_seizure", "seizure_id"],
  ["cctns.t_final_report_final_report_id_seq", "cctns.t_final_report", "final_report_id"],
  ["cctns.t_court_disposal_disposal_id_seq", "cctns.t_court_disposal", "disposal_id"],
  ["cctns.t_appeal_appeal_id_seq", "cctns.t_appeal", "appeal_id"],
];

/** Loads one generated run. Throws RunExistsError (CLI exit 3) when the run or its id range already exists. */
export async function loadRun(client: pg.PoolClient | pg.Client, res: GenResult, log: (s: string) => void = () => undefined): Promise<void> {
  const t0 = Date.now();
  const base = ID_BASE[res.ctx.profile];
  const exists = await client.query(
    `SELECT (SELECT count(*) FROM cctns_truth.generator_run WHERE run_id = $1)::int AS runs,
            (SELECT count(*) FROM cctns.t_fir_registration WHERE fir_id >= $2 AND fir_id < $2 + 50000000)::int AS firs`,
    [res.runId, base],
  );
  if (exists.rows[0].runs > 0 || exists.rows[0].firs > 0) {
    throw new RunExistsError(`ERROR: run ${res.runId} (seed ${res.ctx.seed}, profile ${res.ctx.profile}) or its id range already exists; nothing loaded`);
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL cctns.bulk_load = 'on'");
    await client.query("SET LOCAL synchronous_commit = off");
    await upsertMasters(client, res);
    const byName = new Map(res.tables.map((t) => [`${t.schema}.${t.name}`, t]));
    const order = [
      "cctns_truth.generator_run",
      "cctns.t_person",
      "cctns.t_fir_registration",
      "cctns.t_fir_act_section",
      "cctns.t_crime_details",
      "cctns.t_fir_person",
      "cctns.t_arrest",
      "cctns.t_property_seizure",
      "cctns.t_final_report",
      "cctns.t_court_disposal",
      "cctns.t_appeal",
      "cctns_truth.hotspot",
      "cctns_truth.anomaly_station_week",
      "cctns_truth.repeat_offender",
    ];
    for (const name of order) {
      const t = byName.get(name) as Table;
      if (name === "cctns.t_fir_registration") {
        for (let i = 0; i < t.rows.length; i += 50000) {
          await insertTable(client, { ...t, rows: t.rows.slice(i, i + 50000) });
          log(`[GEN] ${res.ctx.profile} loaded ${Math.min(i + 50000, t.rows.length)}/${t.rows.length} FIRs (${Math.round((Date.now() - t0) / 1000)}s)`);
        }
      } else await insertTable(client, t);
    }
    for (const [seq, tbl, col] of SEQS) {
      await client.query(`SELECT setval('${seq}', COALESCE((SELECT max(${col}) FROM ${tbl}), 1), (SELECT max(${col}) FROM ${tbl}) IS NOT NULL)`);
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
  for (const t of ["m_state", "m_district", "m_police_station", "m_act", "m_section", "m_crime_head", "m_court", "t_person", "t_fir_registration", "t_fir_act_section", "t_crime_details", "t_fir_person", "t_arrest", "t_property_seizure", "t_final_report", "t_court_disposal", "t_appeal"]) {
    await client.query(`ANALYZE cctns.${t}`);
  }
  await client.query("ANALYZE cctns_outbox.fir_change");
}

// ───────────── canonical dump from a database (§5.11) ─────────────
interface DumpSpec {
  schema: string;
  name: string;
  cols: [string, "ts" | "date" | "text"][];
  order: string;
}
const ts = (c: string): [string, "ts"] => [c, "ts"];
const tx = (c: string): [string, "text"] => [c, "text"];
const dt = (c: string): [string, "date"] => [c, "date"];
const C = (c: string) => `${c} COLLATE "C"`;

export const DUMP_SPECS: DumpSpec[] = [
  { schema: "cctns", name: "m_state", cols: [tx("state_cd"), tx("state_name")], order: C("state_cd") },
  { schema: "cctns", name: "m_district", cols: ["dist_cd", "state_cd", "dist_name_en", "dist_name_te"].map(tx), order: C("dist_cd") },
  { schema: "cctns", name: "m_police_station", cols: ["ps_cd", "dist_cd", "ps_name_en", "ps_name_te", "ps_lat", "ps_long", "active_flag"].map(tx), order: C("ps_cd") },
  { schema: "cctns", name: "m_act", cols: ["act_cd", "act_name", "act_short"].map(tx), order: C("act_cd") },
  { schema: "cctns", name: "m_section", cols: ["act_cd", "section_cd", "section_desc"].map(tx), order: `${C("act_cd")}, ${C("section_cd")}` },
  { schema: "cctns", name: "m_crime_head", cols: ["crime_head_cd", "crime_head_en", "crime_head_te", "parent_cd"].map(tx), order: C("crime_head_cd") },
  { schema: "cctns", name: "m_court", cols: ["court_cd", "dist_cd", "court_name"].map(tx), order: C("court_cd") },
  { schema: "cctns", name: "t_person", cols: ["person_id", "name_en", "name_te", "gender_cd", "age_yrs", "relative_name", "address_text", "dist_cd", "mobile_no", "uid_no"].map(tx), order: "person_id" },
  {
    schema: "cctns",
    name: "t_fir_registration",
    cols: [tx("fir_id"), tx("fir_reg_num"), tx("ps_cd"), ts("fir_reg_dt"), ts("info_receipt_dt"), ts("occ_from_dt"), ts("occ_to_dt"), tx("occ_place_text"), tx("occ_lat"), tx("occ_long"), tx("occ_geo_prec_cd"), tx("complainant_id"), tx("brief_facts"), tx("fir_status_cd"), tx("record_version"), ts("updated_dt")],
    order: "fir_id",
  },
  { schema: "cctns", name: "t_fir_act_section", cols: ["fir_id", "act_cd", "section_cd"].map(tx), order: `fir_id, ${C("act_cd")}, ${C("section_cd")}` },
  { schema: "cctns", name: "t_crime_details", cols: ["fir_id", "crime_head_cd", "modus_operandi", "property_value", "weapon_used"].map(tx), order: "fir_id" },
  { schema: "cctns", name: "t_fir_person", cols: ["fir_id", "person_id", "role_cd"].map(tx), order: `fir_id, person_id, ${C("role_cd")}` },
  { schema: "cctns", name: "t_arrest", cols: [tx("arrest_id"), tx("fir_id"), tx("person_id"), tx("arrest_type_cd"), ts("arrest_dt"), tx("ps_cd")], order: "arrest_id" },
  { schema: "cctns", name: "t_property_seizure", cols: [tx("seizure_id"), tx("fir_id"), tx("property_type_cd"), tx("description"), tx("quantity"), tx("unit_cd"), tx("value_inr"), ts("seizure_dt")], order: "seizure_id" },
  { schema: "cctns", name: "t_final_report", cols: [tx("final_report_id"), tx("fir_id"), tx("report_type_cd"), ts("report_dt"), tx("court_cd"), tx("accused_count")], order: "final_report_id" },
  { schema: "cctns", name: "t_court_disposal", cols: [tx("disposal_id"), tx("fir_id"), tx("court_cd"), ts("disposal_dt"), tx("result_cd")], order: "disposal_id" },
  { schema: "cctns", name: "t_appeal", cols: [tx("appeal_id"), tx("disposal_id"), ts("appeal_dt"), tx("appellate_court"), tx("result_cd")], order: "appeal_id" },
  { schema: "cctns_truth", name: "generator_run", cols: ["run_id", "seed", "profile", "params", "generator_card"].map(tx), order: "run_id" },
  { schema: "cctns_truth", name: "hotspot", cols: [tx("hotspot_id"), tx("run_id"), tx("crime_head_cd"), tx("centre_lat"), tx("centre_long"), tx("radius_m"), dt("active_from"), dt("active_to")], order: "hotspot_id" },
  { schema: "cctns_truth", name: "anomaly_station_week", cols: [tx("run_id"), tx("ps_cd"), tx("crime_head_cd"), dt("week_start")], order: `run_id, ${C("ps_cd")}, ${C("crime_head_cd")}, week_start` },
  { schema: "cctns_truth", name: "repeat_offender", cols: ["run_id", "person_id"].map(tx), order: "run_id, person_id" },
];

/** Every table as canonical rows (COPY-text values), same layout as the dry run. */
export async function dumpTables(client: pg.PoolClient | pg.Client): Promise<Table[]> {
  const out: Table[] = [];
  for (const s of DUMP_SPECS) {
    const sel = s.cols
      .map(([c, k], i) => (k === "ts" ? `to_char(${c}, 'YYYY-MM-DD HH24:MI:SS')` : k === "date" ? `to_char(${c}, 'YYYY-MM-DD')` : `${c}::text`) + ` AS c${i}`)
      .join(", ");
    const r = await client.query({ text: `SELECT ${sel} FROM ${s.schema}.${s.name} ORDER BY ${s.order}`, rowMode: "array" });
    out.push({ schema: s.schema, name: s.name, columns: s.cols.map((c) => c[0]), types: [], rows: r.rows as (string | null)[][] });
  }
  return out;
}
