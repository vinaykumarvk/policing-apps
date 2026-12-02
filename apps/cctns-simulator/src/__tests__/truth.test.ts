/**
 * TS-FR002-UNIT-02 planted truth — FR-002-tests TC-021..TC-025 (AC-002-6, AC-002-7; AT-FR002-11, AT-FR002-15).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { generate } from "../generator";
import { DAY, dayOf } from "../generator/calendar";
import { metresBetween } from "../generator/planting";
import { runIdOf } from "../generator/records";
import { DbUrls, d1k, freshDb, q } from "./helpers";

describe("planted truth in the database (D-SIM-1K)", () => {
  let db: DbUrls;
  beforeAll(async () => {
    db = await freshDb("truth", { load1k: true });
  });

  it("TC-021 generator_run 1 row with the derived run_id; repeat offenders = R careers; 78 hotspots; anomalies > 0", async () => {
    const runs = await q(db.migrator, "SELECT run_id::text, seed, profile FROM cctns_truth.generator_run");
    expect(runs).toEqual([{ run_id: runIdOf(42, "train"), seed: "42", profile: "train" }]);
    const rCareers = d1k().ctx.accused.filter((a) => a.cls === "R").length;
    expect((await q(db.migrator, "SELECT count(*)::int AS n FROM cctns_truth.repeat_offender"))[0].n).toBe(rCareers);
    expect((await q(db.migrator, "SELECT count(*)::int AS n FROM cctns_truth.hotspot"))[0].n).toBe(78);
    expect((await q(db.migrator, "SELECT count(*)::int AS n FROM cctns_truth.anomaly_station_week"))[0].n).toBeGreaterThan(0);
  });

  it("TC-022 repeat-offender label = accused in >= 2 FIRs within 365 days (0 violations both ways)", async () => {
    const rows = await q(
      db.migrator,
      `WITH acc AS (SELECT fp.person_id, f.fir_reg_dt FROM cctns.t_fir_person fp JOIN cctns.t_fir_registration f USING (fir_id) WHERE fp.role_cd='ACC'),
       rep AS (SELECT DISTINCT a.person_id FROM acc a JOIN acc b ON a.person_id=b.person_id AND b.fir_reg_dt > a.fir_reg_dt AND b.fir_reg_dt <= a.fir_reg_dt + interval '365 days')
       SELECT person_id FROM rep EXCEPT SELECT person_id FROM cctns_truth.repeat_offender
       UNION ALL
       SELECT person_id FROM cctns_truth.repeat_offender EXCEPT SELECT person_id FROM rep`,
    );
    expect(rows).toEqual([]);
  });

  it("AT-FR002-11 every label references an existing record", async () => {
    const r = await q(
      db.migrator,
      `SELECT (SELECT count(*) FROM cctns_truth.repeat_offender r LEFT JOIN cctns.t_person p USING (person_id) WHERE p.person_id IS NULL)::int AS persons,
              (SELECT count(*) FROM cctns_truth.anomaly_station_week a LEFT JOIN cctns.m_police_station s USING (ps_cd) WHERE s.ps_cd IS NULL)::int AS stations,
              (SELECT count(*) FROM cctns_truth.anomaly_station_week a WHERE NOT EXISTS (SELECT 1 FROM cctns.t_fir_registration f JOIN cctns.t_crime_details c USING (fir_id)
                 WHERE f.ps_cd = a.ps_cd AND split_part(c.crime_head_cd,'_',1) = a.crime_head_cd AND f.fir_reg_dt >= a.week_start AND f.fir_reg_dt < a.week_start + 7))::int AS weeks`,
    );
    expect(r[0]).toEqual({ persons: 0, stations: 0, weeks: 0 });
  });
});

describe("planted structure (plan export)", () => {
  const res = generate({ seed: 42, firs: 20000, profile: "train" });
  const firById = new Map(res.tables.find((t) => t.name === "t_fir_registration")!.rows.map((r) => [Number(r[0]), r]));

  it("TC-023 every hotspot FIR lies within radius_m of the centre and inside active_from..active_to", () => {
    let n = 0;
    for (const h of res.plan.hotspots) {
      for (const id of h.fir_ids) {
        const f = firById.get(id)!;
        expect(f[10]).toBe("O");
        const d = metresBetween(h.centre_lat, h.centre_long, Number(f[8]), Number(f[9]));
        expect(d, `hotspot ${h.n} FIR ${id}`).toBeLessThanOrEqual(h.radius_m + 1); // 6-dp rounding (< 0.2 m)
        const day = (f[3] as string).slice(0, 10);
        expect(day >= h.active_from && day <= h.active_to).toBe(true);
        n++;
      }
    }
    expect(n).toBeGreaterThan(0);
  });

  it("TC-024 every planted anomaly cell has spike = max(8, ceil(5 sqrt(lambda))) FIRs in that station-week", () => {
    expect(res.plan.anomalies.length).toBeGreaterThan(0);
    for (const a of res.plan.anomalies) {
      expect(a.spike).toBe(Math.max(8, Math.ceil(5 * Math.sqrt(a.lambda))));
      expect(a.fir_ids).toHaveLength(a.spike);
      for (const id of a.fir_ids) {
        const f = firById.get(id)!;
        expect(f[2]).toBe(a.ps_cd);
        const day = dayOf((f[3] as string).slice(0, 10));
        expect(day - dayOf(a.week_start)).toBeGreaterThanOrEqual(0);
        expect(day - dayOf(a.week_start)).toBeLessThan(7);
      }
    }
  });

  it("TC-025 train vs holdout params differ in the §5.9 keys; holdout (excluding prior FIRs) starts >= 2025-01-01 > max train date (AT-FR002-15)", () => {
    const tr = generate({ seed: 42, firs: 1000, profile: "train" });
    const ho = generate({ seed: 42, firs: 1000, profile: "holdout" });
    const keys = ["period", "p_young", "p_index_head_prp", "p_co_accused", "p_weapon", "p_night", "p_prior", "level_multiplier", "head_mix_tilt", "seasonal_phase_shift_days"];
    for (const k of keys) expect(JSON.stringify(ho.params[k]), k).not.toBe(JSON.stringify(tr.params[k]));
    expect(ho.plan.period_firs.min_non_prior_reg_dt >= "2025-01-01 00:00:00").toBe(true);
    expect(tr.plan.period_firs.max_non_prior_reg_dt < "2025-01-01 00:00:00").toBe(true);
    const trFirs = tr.tables.find((t) => t.name === "t_fir_registration")!.rows;
    expect(trFirs.every((r) => (r[3] as string) < "2025-01-01")).toBe(true);
    expect(ho.runId).not.toBe(tr.runId);
    // holdout ids start at 50 000 001 (D-5)
    expect(Number(ho.tables.find((t) => t.name === "t_fir_registration")!.rows[0][0])).toBe(50000001);
    expect(DAY).toBe(86400);
  });
});
