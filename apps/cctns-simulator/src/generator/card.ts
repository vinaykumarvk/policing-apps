/**
 * Generator card (LLD FR-002 §5.12) and the calibration report (AC-002-7, THR-FR002-CALIBRATION).
 * Deterministic: depends only on the run's parameters and generated counts (no clock, no host data).
 */
import type { Ctx } from "./careers";
import type { RecordStats } from "./records";

export type CalStatus = "PASS" | "FAIL" | "NOT_CALIBRATED";
export interface LeafCalibration {
  leaf: string;
  ref: number;
  gen: number;
  deviation: number; // relative for ref >= 1 %, absolute (share points) for ref < 1 %
  rule: "relative<=0.10" | "absolute<=0.001";
  status: CalStatus;
}
export interface MonthCalibration {
  month: number;
  ref: number;
  gen: number;
  ratio: number;
  status: CalStatus;
}
export interface CalibrationReport {
  headSource: string;
  headStatus: CalStatus;
  leaves: LeafCalibration[];
  monthSource: string;
  monthStatus: CalStatus;
  months: MonthCalibration[];
}

const DAYS_IN_MONTH = (year: number, m: number) => new Date(Date.UTC(year, m + 1, 0)).getUTCDate();

/** TC-019 / TC-020 rules. Head mix is judged on every generated FIR; months on FIRs inside the profile period. */
export function calibrationReport(ctx: Ctx, stats: RecordStats): CalibrationReport {
  const shares = ctx.leafShares;
  const total = Object.values(stats.leafCounts).reduce((a, b) => a + b, 0);
  const src = ctx.m.calibration.crime_head_share.source;
  const fallback = src.startsWith("FALLBACK");
  const leaves: LeafCalibration[] = ctx.m.leaves.map((l, i) => {
    const ref = shares[i];
    const gen = total ? stats.leafCounts[l.crime_head_cd] / total : 0;
    const rel = ref >= 0.01;
    const deviation = rel ? Math.abs(gen - ref) / ref : Math.abs(gen - ref);
    const ok = rel ? deviation <= 0.1 : deviation <= 0.001;
    return { leaf: l.crime_head_cd, ref, gen, deviation, rule: rel ? "relative<=0.10" : "absolute<=0.001", status: fallback ? "FAIL" : ok ? "PASS" : "FAIL" };
  });
  const headStatus: CalStatus = leaves.every((l) => l.status === "PASS") ? "PASS" : "FAIL";
  // monthly: days-weighted monthly_index share over the profile's months
  const mi = ctx.m.calibration.monthly_index;
  const startYear = Number(ctx.params.period[0].slice(0, 4));
  const endYear = Number(ctx.params.period[1].slice(0, 4));
  const w = new Array(12).fill(0);
  for (let y = startYear; y <= endYear; y++) for (let m = 0; m < 12; m++) w[m] += mi.values[m] * DAYS_IN_MONTH(y, m);
  const wTot = w.reduce((a, b) => a + b, 0);
  const assumption = mi.source === "ASSUMPTION";
  const months: MonthCalibration[] = w.map((x, m) => {
    const ref = x / wTot;
    const gen = stats.periodFirs ? stats.monthCounts[m] / stats.periodFirs : 0;
    const ratio = ref ? gen / ref : 0;
    const status: CalStatus = assumption ? "NOT_CALIBRATED" : Math.abs(ratio - 1) <= 0.1 ? "PASS" : "FAIL";
    return { month: m + 1, ref, gen, ratio, status };
  });
  const monthStatus: CalStatus = assumption ? "NOT_CALIBRATED" : months.every((m) => m.status === "PASS") ? "PASS" : "FAIL";
  return { headSource: src, headStatus, leaves, monthSource: mi.source, monthStatus, months };
}

const pct = (x: number) => (x * 100).toFixed(2) + " %";

export interface CardInput {
  ctx: Ctx;
  runId: string;
  stats: RecordStats;
  planted: { repeatOffenders: number; hotspots: number; anomalies: number; careers: number; coAccused: number; plantedFirs: number; backgroundFirs: number; priorBeforePeriod: number };
  cal: CalibrationReport;
}

export function renderCard(inp: CardInput): string {
  const { ctx, runId, stats, planted, cal } = inp;
  const p = ctx.params;
  const L: string[] = [];
  L.push(`# CCTNS simulator — generator card`);
  L.push("");
  L.push(`Run \`${runId}\` · seed ${ctx.seed} · profile \`${ctx.profile}\` · --firs ${ctx.N} · generator_version 1`);
  L.push("");
  L.push("## Purpose");
  L.push("Synthetic stand-in for the Andhra Pradesh CCTNS (NCRB IIF-1 … IIF-7) used to build and evaluate AP KAVACH (BR-G1). Every person, name, address, phone and identifier is synthetic; no real person is represented. Aadhaar-like numbers fail the Verhoeff check; mobile numbers use the unallocated `5` series. Caste, religion and community fields are absent (BR-G7).");
  L.push("");
  L.push("## Sources and assumptions");
  L.push(`- Crime-head mix: ${cal.headSource}`);
  L.push(`- Monthly seasonality: ${cal.monthSource === "ASSUMPTION" ? "ASSUMPTION (no published monthly AP source; FR-002 O-1) — reported NOT_CALIBRATED" : cal.monthSource}`);
  L.push("- District populations: 2011 Census aggregated to the 2022 districts (approximate, relative weights only); HQ coordinates approximate public values.");
  L.push("- District × head tilt: none (all 1.0, no published district mix transcribed).");
  L.push(`- Planted-volume scale: hotspot intensity and anomaly rate × min(1, N / ${p.planted_volume_reference_firs}) = ${ctx.volumeScale} for this run (interpretation recorded in docs/reviews/P03-escalation.md E-2).`);
  L.push(`- careers_per_fir = ${p.careers_per_fir}: AM-002-7 design-time search (scripts/choose-careers.ts) — largest value in 0.20..0.35 with train seed 42 / 100 000 planting ≤ 0.65 N and every leaf ≤ 0.90 × reference (strict AM-002-7 rule); fixed for all profiles and sizes. AM-002-10 keeps 0.26 and raises the planted ceiling to 0.70 N. Run-time guard (AM-002-8): planted per leaf ≤ 0.90 × reference + 3 × √reference.`);
  L.push("- Repeat-offender signal (AM-002-9, chosen on train only by scripts/choose-prior.ts, train-CV precision 0.868 / recall 0.809): p(prior|R) 0.95 (holdout 0.859 by the drift rule), R extra FIRs 1 + Poisson(1.0). TC-026 holdout: seed 44 / 20 000; seed 43 is retired for TC-026 (evaluated once before AM-002-9).");
  L.push("- Index-head PRP odds (AM-002-1): train R 0.40 / N 0.04; holdout R = N + 0.9 × (R − N) = 0.364 (the §5.9 holdout signal rule). Co-accused of R careers are class R with p 0.5 (AM-002-2). Anomaly cells per head ∝ calibrated head mix (AM-002-6).");
  L.push("");
  L.push("## Parameters");
  L.push("| Parameter | Value (R / N where applicable) |");
  L.push("|---|---|");
  const cp = (x: { R: number; N: number }) => `${x.R} / ${x.N}`;
  L.push(`| period | ${p.period[0]} … ${p.period[1]} |`);
  L.push(`| repeat base rate | ${p.repeat_base_rate} |`);
  L.push(`| careers | round(${p.careers_per_fir} × N) = ${planted.careers} |`);
  L.push(`| p(young 18–30) | ${cp(p.p_young)} |`);
  L.push(`| p(index head PRP) | ${cp(p.p_index_head_prp)} |`);
  L.push(`| p(co-accused ≥ 1) | ${cp(p.p_co_accused)} |`);
  L.push(`| p(weapon) | ${cp(p.p_weapon)} |`);
  L.push(`| p(night) | ${cp(p.p_night)} |`);
  L.push(`| p(prior 366–1095 d) | ${cp(p.p_prior)} |`);
  L.push(`| extra FIRs after index (R) | 1 + Poisson(${p.extra_firs_poisson}) |`);
  L.push(`| anomaly rate / spike | ${p.anomaly_rate} / max(${p.anomaly_spike_min}, ⌈${p.anomaly_spike_k}√λ⌉), weeks ≥ ${p.anomaly_min_week_index} |`);
  L.push(`| hotspots per district / radius / duration / intensity | ${p.hotspots_per_district} / ${p.hotspot_radius_m[0]}–${p.hotspot_radius_m[1]} m / ${p.hotspot_duration_weeks[0]}–${p.hotspot_duration_weeks[1]} wk / Poisson(${p.hotspot_intensity_per_week})·wk⁻¹ |`);
  L.push(`| level multiplier on background | ${p.level_multiplier} |`);
  L.push(`| head-mix tilt | ${Object.keys(p.head_mix_tilt).length ? Object.entries(p.head_mix_tilt).map(([k, v]) => `${k} ×${v}`).join(", ") + ", renormalised" : "none"} |`);
  L.push(`| seasonal phase shift | ${p.seasonal_phase_shift_days} days |`);
  L.push("");
  L.push("## Planted truth");
  L.push(`- Repeat offenders (cctns_truth.repeat_offender): ${planted.repeatOffenders}`);
  L.push(`- Hotspots (cctns_truth.hotspot): ${planted.hotspots}`);
  L.push(`- Anomalous station-weeks (cctns_truth.anomaly_station_week): ${planted.anomalies}`);
  L.push(`- Co-accused persons: ${planted.coAccused}; planted FIRs: ${planted.plantedFirs}; background FIRs: ${planted.backgroundFirs}; prior FIRs before the period: ${planted.priorBeforePeriod}`);
  L.push(`- FIRs: ${stats.firCount}; persons: ${stats.persons}`);
  L.push("");
  L.push("## Calibration report");
  L.push(`Head mix: **${cal.headStatus}** (rule: leaves with reference share ≥ 1 % within ±10 % relative; smaller leaves within ±0.1 percentage point).`);
  L.push("");
  L.push("| Leaf | Reference | Generated | Deviation | Status |");
  L.push("|---|---|---|---|---|");
  for (const l of cal.leaves) L.push(`| ${l.leaf} | ${pct(l.ref)} | ${pct(l.gen)} | ${l.rule.startsWith("rel") ? pct(l.deviation) + " rel" : (l.deviation * 100).toFixed(3) + " pp"} | ${l.status} |`);
  L.push("");
  L.push(`Monthly seasonality: **${cal.monthStatus}**.`);
  L.push("");
  L.push("| Month | Reference | Generated | Ratio | Status |");
  L.push("|---|---|---|---|---|");
  for (const m of cal.months) L.push(`| ${m.month} | ${pct(m.ref)} | ${pct(m.gen)} | ${m.ratio.toFixed(3)} | ${m.status} |`);
  L.push("");
  L.push("## Known unrealism");
  for (const u of [
    "Range grouping of districts is synthetic.",
    "Station names (\"<district> PS <nn>\") and positions are synthetic; stations may fall outside true district polygons and coastal half-disks are approximate.",
    "Seasonality is uniform within a district (no district-specific calendar).",
    "The planted repeat-offender signal is deliberately strong.",
    "Co-accused are always new persons.",
    "No person ever changes (no updates to t_person).",
    "Holdout prior FIRs are dated inside the train period (their registration serials start at 90001).",
    "Every accused FIR comes from a planted career; background, hotspot and anomaly FIRs have no accused.",
  ])
    L.push(`- ${u}`);
  L.push("");
  return L.join("\n");
}
