/**
 * TS-FR002-UNIT-02 calibration — FR-002-tests TC-019, TC-020 (AC-002-7, THR-FR002-CALIBRATION; AT-FR002-13).
 * Shares are recomputed here from the generated t_crime_details rows (not taken from the card's own report).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { generate, GenResult } from "../generator";
import { calibrationReport } from "../generator/card";

const cal = JSON.parse(readFileSync(path.resolve(__dirname, "../../data/calibration.json"), "utf8"));
let res: GenResult | null = null;
const run = () => (res ??= generate({ seed: 42, firs: 100000, profile: "train" }));

describe("calibration (AC-002-7)", () => {
  it("TC-019 head mix: leaves >= 1 % within ±10 % relative, smaller leaves within ±0.1 pp; never on FALLBACK numbers", () => {
    expect(String(cal.crime_head_share.source).startsWith("FALLBACK"), "calibration.json still carries the FALLBACK shares").toBe(false);
    const r = run();
    const crime = r.tables.find((t) => t.name === "t_crime_details")!;
    const counts: Record<string, number> = {};
    for (const row of crime.rows) counts[row[1] as string] = (counts[row[1] as string] ?? 0) + 1;
    const n = crime.rows.length;
    expect(n).toBe(100000);
    const failures: string[] = [];
    for (const [leaf, ref] of Object.entries<number>(cal.crime_head_share.shares)) {
      const gen = (counts[leaf] ?? 0) / n;
      const ok = ref >= 0.01 ? Math.abs(gen - ref) / ref <= 0.1 : Math.abs(gen - ref) <= 0.001;
      if (!ok) failures.push(`${leaf}: reference ${(ref * 100).toFixed(2)} %, generated ${(gen * 100).toFixed(2)} %`);
    }
    expect(failures, "leaves outside THR-FR002-CALIBRATION").toEqual([]);
    expect(r.cal.headStatus).toBe("PASS");
  });

  it("TC-020 monthly: NOT_CALIBRATED (reported, not failed) while monthly_index.source = ASSUMPTION, else every month within ±10 %", () => {
    const r = run();
    const rep = calibrationReport(r.ctx, r.stats);
    if (cal.monthly_index.source === "ASSUMPTION") {
      expect(rep.monthStatus).toBe("NOT_CALIBRATED");
      expect(r.card).toContain("Monthly seasonality: **NOT_CALIBRATED**");
      console.log(`[TC-020] monthly seasonality NOT_CALIBRATED (source ASSUMPTION); ratios ${rep.months.map((m) => m.ratio.toFixed(3)).join(" ")}`);
    } else {
      expect(rep.months.filter((m) => Math.abs(m.ratio - 1) > 0.1)).toEqual([]);
    }
  });

  it("AT-FR002-14 the generator card has purpose, sources (NCRB 2022 AP tables), parameters, planted truth, calibration report and known unrealism", () => {
    const card = run().card;
    for (const h of ["## Purpose", "## Sources and assumptions", "## Parameters", "## Planted truth", "## Calibration report", "## Known unrealism"]) expect(card).toContain(h);
    expect(card).toMatch(/Crime in India 2022/);
    expect(card).toMatch(/Table 1A\.4/);
  });
});
