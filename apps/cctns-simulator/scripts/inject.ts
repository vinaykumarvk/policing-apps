/**
 * Live injector (LLD FR-002 §5.13; used by FR-009 tests and NFR-2).
 *   inject.ts --count <n> --per-minute <r> [--update-ratio 0.2] [--rollback-ratio 0.05] [--seed 7]
 * Connects as CCTNS_SIM_DATABASE_URL (cctns_writer, triggers active). Each tick is one transaction:
 *  - insert: a new FIR (ids from sequences, today's IST date-time, background rules, one new accused person with a
 *    synthetic valid mobile number — ADR-006 P5-06 — crime details, section) — every child insert bumps the FIR
 *    version (D-9);
 *  - update (--update-ratio): a random UI FIR -> CS plus a t_final_report;
 *  - rollback (--rollback-ratio): the insert, then ROLLBACK; prints `ROLLED_BACK <fir_reg_num>`.
 * Prints `COMMITTED <fir_id> <record_version>` for every committed change.
 * Registration serials of injected FIRs are 50000 + (fir_id mod 50000), so a rolled-back number is never reused.
 */
import pg from "pg";
import { resolveSslConfig } from "../src/db";
import { Alias } from "../src/generator/alias";
import { BNS_FROM } from "../src/generator/records";
import { loadMasters } from "../src/generator/masters";
import { Rng, stream } from "../src/generator/prng";

export interface InjectOptions {
  count: number;
  perMinute: number;
  updateRatio: number;
  rollbackRatio: number;
  seed: number;
}

export function parseInjectArgs(argv: string[]): InjectOptions {
  const get = (f: string, d?: string) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : d;
  };
  const num = (f: string, d: string | undefined, lo: number, hi: number) => {
    const v = Number(get(f, d));
    if (get(f, d) === undefined || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`ERROR: ${f}: number ${lo}..${hi} required`);
    return v;
  };
  return {
    count: Math.floor(num("--count", undefined, 1, 1000000)),
    perMinute: num("--per-minute", undefined, 1, 60000),
    updateRatio: num("--update-ratio", "0.2", 0, 1),
    rollbackRatio: num("--rollback-ratio", "0.05", 0, 1),
    seed: Math.floor(num("--seed", "7", 0, 2147483647)),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
function istNow(): { ts: string; year: number; sec: number } {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  return {
    ts: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
    year: d.getUTCFullYear(),
    sec: Math.floor(d.getTime() / 1000),
  };
}

async function insertFir(c: pg.Client, rng: Rng): Promise<{ firId: number; regNum: string }> {
  const m = loadMasters();
  const st = m.stations[new Alias(m.stations.map((s) => s.p)).draw(rng)];
  const leafIdx = new Alias(m.leaves.map((l) => m.calibration.crime_head_share.shares[l.crime_head_cd] ?? 0)).draw(rng);
  const leaf = m.leaves[leafIdx];
  const now = istNow();
  const firId = Number((await c.query("SELECT nextval('cctns.t_fir_registration_fir_id_seq') AS id")).rows[0].id);
  const regNum = `${st.ps_cd}/${now.year}/${String(50000 + (firId % 50000)).padStart(5, "0")}`;
  const given = rng.pick(m.names.male);
  const house = rng.pick(m.names.house);
  const comp = await c.query(
    "INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, dist_cd, mobile_no) VALUES ($1, $2, 'M', $3, $4, $5) RETURNING person_id",
    [`${house[0]} ${given[0]}`, `${house[1]} ${given[1]}`, rng.int(18, 75), st.dist_cd, "5" + String(rng.int(100000000, 999999999))],
  );
  const g2 = rng.pick(m.names.male);
  const h2 = rng.pick(m.names.house);
  const accAge = rng.int(18, 65);
  const mo = rng.pick(m.mo[leaf.crime_head_cd]);
  // ADR-006 P5-06 (D-P5-6): the accused gets a synthetic mobile number that normalizes (10 digits starting 6-9), so the
  // entity journey can match it across domains. Drawn after every earlier draw, so the rest of a seeded run is unchanged.
  const accMobile = String(rng.int(6, 9)) + String(rng.int(0, 999999999)).padStart(9, "0");
  const acc = await c.query(
    "INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, dist_cd, mobile_no) VALUES ($1, $2, 'M', $3, $4, $5) RETURNING person_id",
    [`${h2[0]} ${g2[0]}`, `${h2[1]} ${g2[1]}`, accAge, st.dist_cd, accMobile],
  );
  await c.query(
    `INSERT INTO cctns.t_fir_registration (fir_id, fir_reg_num, ps_cd, fir_reg_dt, info_receipt_dt, occ_place_text, occ_geo_prec_cd, complainant_id, brief_facts, fir_status_cd)
     VALUES ($1, $2, $3, $4::timestamp, $4::timestamp, $5, 'S', $6, $7, 'UI')`,
    [firId, regNum, st.ps_cd, now.ts, `Near ${st.name_en}`, comp.rows[0].person_id, `${mo}. Reported by complainant at ${st.name_en}.`],
  );
  await c.query("INSERT INTO cctns.t_crime_details (fir_id, crime_head_cd, modus_operandi) VALUES ($1, $2, $3)", [firId, leaf.crime_head_cd, mo]);
  const sec = now.sec >= BNS_FROM ? leaf.section_from_2024_07_01 : leaf.section_before_2024_07_01;
  await c.query("INSERT INTO cctns.t_fir_act_section (fir_id, act_cd, section_cd) VALUES ($1, $2, $3)", [firId, sec.act_cd, sec.section_cd]);
  await c.query("INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'COMP'), ($1, $3, 'ACC')", [firId, comp.rows[0].person_id, acc.rows[0].person_id]);
  return { firId, regNum };
}

export async function runInject(url: string, o: InjectOptions, out: (line: string) => void = console.log): Promise<void> {
  // one stream decides the kind of each tick, another draws the content, so the commit/update/rollback mix
  // depends only on --seed and the ratios
  const decide = stream(o.seed, "inject", "inject");
  const rng = stream(o.seed, "inject", "records");
  const c = new pg.Client({ connectionString: url, ssl: resolveSslConfig(url) });
  await c.connect();
  const gap = 60000 / o.perMinute;
  try {
    for (let i = 0; i < o.count; i++) {
      const t0 = Date.now();
      const u = decide.uniform();
      await c.query("BEGIN");
      try {
        if (u < o.rollbackRatio) {
          const { regNum } = await insertFir(c, rng);
          await c.query("ROLLBACK");
          out(`ROLLED_BACK ${regNum}`);
        } else if (u < o.rollbackRatio + o.updateRatio) {
          const r = await c.query("SELECT fir_id, ps_cd, fir_reg_dt FROM cctns.t_fir_registration WHERE fir_status_cd = 'UI' ORDER BY fir_id DESC LIMIT 1 OFFSET $1", [rng.int(0, 50)]);
          if (!r.rowCount) {
            const { firId } = await insertFir(c, rng);
            const v = await c.query("SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]);
            await c.query("COMMIT");
            out(`COMMITTED ${firId} ${v.rows[0].record_version}`);
          } else {
            const firId = Number(r.rows[0].fir_id);
            await c.query("UPDATE cctns.t_fir_registration SET fir_status_cd = 'CS' WHERE fir_id = $1", [firId]);
            const court = `${String(r.rows[0].ps_cd).slice(0, 4)}C02`;
            await c.query("INSERT INTO cctns.t_final_report (fir_id, report_type_cd, report_dt, court_cd, accused_count) VALUES ($1, 'CS', $2::timestamp, $3, 1)", [firId, istNow().ts, court]);
            const v = await c.query("SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]);
            await c.query("COMMIT");
            out(`COMMITTED ${firId} ${v.rows[0].record_version}`);
          }
        } else {
          const { firId } = await insertFir(c, rng);
          const v = await c.query("SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]);
          await c.query("COMMIT");
          out(`COMMITTED ${firId} ${v.rows[0].record_version}`);
        }
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw e;
      }
      const wait = gap - (Date.now() - t0);
      if (wait > 0 && i < o.count - 1) await new Promise((r) => setTimeout(r, wait));
    }
  } finally {
    await c.end();
  }
}

if (require.main === module) {
  let opts: InjectOptions;
  try {
    opts = parseInjectArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const url = process.env.CCTNS_SIM_DATABASE_URL;
  if (!url) {
    console.error("FATAL: CCTNS_SIM_DATABASE_URL must be set");
    process.exit(1);
  }
  runInject(url, opts).catch((e) => {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  });
}
