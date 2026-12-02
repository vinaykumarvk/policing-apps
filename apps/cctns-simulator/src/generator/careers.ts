/**
 * Generation context + careers (repeat offenders, AC-002-6) — LLD FR-002 §5.3 steps 2–4, §5.9.
 * Every random draw of this step comes from stream `careers`, in career order.
 */
import { Alias } from "./alias";
import { DAY, Period, Profile, Week, monthOfDay, periodOf, weeksOf } from "./calendar";
import { Masters, TOP_HEADS, loadMasters } from "./masters";
import { Rng, stream } from "./prng";

export interface ClassParam {
  R: number;
  N: number;
}
/** §5.9 parameters (recorded in generator_run.params). */
export interface GenParams {
  period: [string, string];
  repeat_base_rate: number;
  careers_per_fir: number; // P = round(careers_per_fir × N)
  p_young: ClassParam;
  p_index_head_prp: ClassParam;
  p_co_accused: ClassParam;
  p_weapon: ClassParam;
  p_night: ClassParam;
  p_prior: ClassParam;
  extra_firs_poisson: number; // R: 1 + Poisson(x)
  p_co_accused_repeat_of_r: number; // AM-002-2: co-accused on an R career's index FIR is class R with this p
  anomaly_rate: number;
  anomaly_spike_min: number;
  anomaly_spike_k: number;
  anomaly_min_week_index: number;
  hotspots_per_district: number;
  hotspot_radius_m: [number, number];
  hotspot_duration_weeks: [number, number];
  hotspot_intensity_per_week: number;
  level_multiplier: number;
  head_mix_tilt: Record<string, number>;
  seasonal_phase_shift_days: number;
  /**
   * Interpretation (see docs/reviews/P03-escalation.md item E-2): hotspot intensity and the anomaly planting rate
   * are multiplied by min(1, N / planted_volume_reference_firs) so that small datasets (--firs 1000, TC-005) keep
   * N_bg >= 0.2 N. At N >= 100 000 the §5.9 values apply unchanged.
   */
  planted_volume_reference_firs: number;
}

export function paramsFor(profile: Profile): GenParams {
  const common = {
    repeat_base_rate: 0.2,
    // AM-002-7 (LLD FR-002 §12): largest value in 0.20..0.35 with train seed 42 / 100 000 planting <= 0.65 N and
    // passing the 0.90 x reference guard — chosen by scripts/choose-careers.ts (0.26: planted 0.6431 N); fixed for
    // every profile and size
    careers_per_fir: 0.26,
    extra_firs_poisson: 1.0, // AM-002-9 (was 0.6): second-round search, same for both profiles
    p_co_accused_repeat_of_r: 0.5,
    anomaly_rate: 0.002,
    anomaly_spike_min: 8,
    anomaly_spike_k: 5,
    anomaly_min_week_index: 12,
    hotspots_per_district: 3,
    hotspot_radius_m: [300, 800] as [number, number],
    hotspot_duration_weeks: [16, 40] as [number, number],
    hotspot_intensity_per_week: 3,
    planted_volume_reference_firs: 100000,
  };
  if (profile === "train") {
    return {
      ...common,
      period: ["2022-01-01", "2024-12-31"],
      p_young: { R: 0.85, N: 0.35 },
      p_index_head_prp: { R: 0.4, N: 0.04 }, // AM-002-1 (LLD FR-002 §12)
      p_co_accused: { R: 0.75, N: 0.35 },
      p_weapon: { R: 0.45, N: 0.12 },
      p_night: { R: 0.65, N: 0.3 },
      p_prior: { R: 0.95, N: 0.04 }, // AM-002-9: train-only search (scripts/choose-prior.ts)
      level_multiplier: 1.0,
      head_mix_tilt: {},
      seasonal_phase_shift_days: 0,
    };
  }
  return {
    ...common,
    period: ["2025-01-01", "2025-12-31"],
    p_young: { R: 0.8, N: 0.35 },
    p_index_head_prp: { R: 0.364, N: 0.04 }, // AM-002-1 under the §5.9 holdout rule: N + 0.9 × (R − N)
    p_co_accused: { R: 0.71, N: 0.35 },
    p_weapon: { R: 0.417, N: 0.12 },
    p_night: { R: 0.615, N: 0.3 },
    p_prior: { R: 0.859, N: 0.04 }, // AM-002-9 under the holdout drift rule: N + 0.9 × (R − N)
    level_multiplier: 1.08,
    head_mix_tilt: { PRP: 1.05, ECO: 1.1 },
    seasonal_phase_shift_days: 14,
  };
}

export type FirKind = "index" | "extra" | "prior" | "hotspot" | "anomaly" | "background";
/** Planting step number used for tie-breaking (§5.3 step 8). */
export const STEP: Record<FirKind, number> = { index: 4, extra: 4, prior: 4, hotspot: 5, anomaly: 6, background: 7 };

export interface FirPlan {
  kind: FirKind;
  order: number; // draw order within the run
  ts: number; // fir_reg_dt (naive IST seconds)
  st: number; // station index
  leaf: number; // leaf index
  accused: number[]; // accused person-plan indexes
  weapon?: string | null; // career index FIRs: weapon from the career flag (null = none)
  occ?: { lat: number; long: number }; // hotspot FIRs: occurrence point
  hotspot?: number;
}

export interface AccusedPlan {
  cls: "R" | "N";
  career: number; // career index (co-accused: the career whose index FIR they share)
  coAccused: boolean;
  gender: "M" | "F" | "T";
  age: number;
}

export interface Ctx {
  seed: number;
  profile: Profile;
  N: number;
  params: GenParams;
  period: Period;
  weeks: Week[];
  m: Masters;
  leafShares: number[]; // calibrated shares (holdout: head tilt applied), sum 1
  leafTop: number[]; // leaf -> top-head index
  leafAliasAll: Alias;
  leafAliasByTop: Alias[]; // within-head calibrated shares
  leafAliasNonPrp: Alias;
  leafIdxByTop: number[][];
  topShareByDist: number[][]; // p(h | d)
  stationAlias: Alias;
  stationAliasByDist: Alias[];
  distAlias: Alias;
  hourAlias: Alias;
  dayHourAlias: Alias; // hour profile restricted to 06–21
  weekSeasonDays: number[]; // season(w) × days(w) / Σ
  volumeScale: number;
  firs: FirPlan[];
  accused: AccusedPlan[];
  orderSeq: number;
}

export function makeCtx(seed: number, profile: Profile, N: number, overrides: Partial<GenParams> = {}): Ctx {
  const m = loadMasters();
  const params = { ...paramsFor(profile), ...overrides };
  const period = periodOf(profile);
  const weeks = weeksOf(period);
  const tops = TOP_HEADS as readonly string[];
  const leafTop = m.leaves.map((l) => tops.indexOf(l.parent_cd));
  const base = m.leaves.map((l) => m.calibration.crime_head_share.shares[l.crime_head_cd] ?? 0);
  const tilted = base.map((s, i) => s * (params.head_mix_tilt[tops[leafTop[i]]] ?? 1));
  const tot = tilted.reduce((a, b) => a + b, 0);
  const leafShares = tilted.map((s) => s / tot);
  const leafIdxByTop = tops.map((_, t) => m.leaves.map((_, i) => i).filter((i) => leafTop[i] === t));
  const topShare = tops.map((_, t) => leafIdxByTop[t].reduce((a, i) => a + leafShares[i], 0));
  const topShareByDist = m.districts.map((d) => {
    const tilt = m.calibration.district_head_tilt[d.dist_cd] ?? {};
    const w = topShare.map((s, t) => s * (tilt[tops[t]] ?? 1));
    const sw = w.reduce((a, b) => a + b, 0);
    return w.map((x) => x / sw);
  });
  const monthly = m.calibration.monthly_index.values;
  const season = weeks.map((w) => monthly[monthOfDay(w.thursdayDay + Math.round(params.seasonal_phase_shift_days))] * w.days);
  const sTot = season.reduce((a, b) => a + b, 0);
  const hw = m.hourWeights;
  return {
    seed,
    profile,
    N,
    params,
    period,
    weeks,
    m,
    leafShares,
    leafTop,
    leafAliasAll: new Alias(leafShares),
    leafAliasByTop: leafIdxByTop.map((idx) => new Alias(idx.map((i) => leafShares[i]))),
    leafAliasNonPrp: new Alias(leafShares.map((s, i) => (tops[leafTop[i]] === "PRP" ? 0 : s))),
    leafIdxByTop,
    topShareByDist,
    stationAlias: new Alias(m.stations.map((s) => s.p)),
    stationAliasByDist: m.stationsByDist.map((idx) => new Alias(idx.map((i) => m.stations[i].weight))),
    distAlias: new Alias(m.distWeight),
    hourAlias: new Alias(hw),
    dayHourAlias: new Alias(hw.map((w, h) => (h >= 6 && h <= 21 ? w : 0))),
    weekSeasonDays: season.map((x) => x / sTot),
    volumeScale: Math.min(1, N / params.planted_volume_reference_firs),
    firs: [],
    accused: [],
    orderSeq: 0,
  };
}

/** Leaf drawn within a top head by calibrated within-head shares. */
export function leafInTop(ctx: Ctx, rng: Rng, top: number): number {
  return ctx.leafIdxByTop[top][ctx.leafAliasByTop[top].draw(rng)];
}

/** Station drawn by p(s) restricted to district `di`. */
export function stationInDist(ctx: Ctx, rng: Rng, di: number): number {
  return ctx.m.stationsByDist[di][ctx.stationAliasByDist[di].draw(rng)];
}

/** Time of day: hour from the hour profile (or a supplied hour), uniform minute and second. */
export function timeOfDay(ctx: Ctx, rng: Rng, mode: "profile" | "night" | "day"): number {
  let hour: number;
  if (mode === "night") hour = [22, 23, 0, 1, 2, 3, 4, 5][rng.int(0, 7)];
  else if (mode === "day") hour = ctx.dayHourAlias.draw(rng);
  else hour = ctx.hourAlias.draw(rng);
  return hour * 3600 + rng.int(0, 59) * 60 + rng.int(0, 59);
}

export function addFir(ctx: Ctx, f: Omit<FirPlan, "order">): FirPlan {
  const fp = { ...f, order: ctx.orderSeq++ } as FirPlan;
  ctx.firs.push(fp);
  return fp;
}

function drawGender(rng: Rng): "M" | "F" | "T" {
  const u = rng.uniform();
  return u < 0.88 ? "M" : u < 0.99 ? "F" : "T";
}
const WEAPONS = ["knife", "stick", "iron rod", "country-made pistol", "stone"];

export interface CareerSummary {
  careers: number;
  repeat: number;
  coAccused: number;
  priorBeforePeriod: number;
}

/** §5.3 step 4 — careers. */
export function plantCareers(ctx: Ctx): CareerSummary {
  const rng = stream(ctx.seed, ctx.profile, "careers");
  const p = ctx.params;
  const P = Math.round(p.careers_per_fir * ctx.N);
  const { startDay, endDay, start, end } = ctx.period;
  const prp = (TOP_HEADS as readonly string[]).indexOf("PRP");
  let repeat = 0;
  let co = 0;
  let priorBefore = 0;
  for (let c = 0; c < P; c++) {
    const cls: "R" | "N" = rng.bern(p.repeat_base_rate) ? "R" : "N";
    if (cls === "R") repeat++;
    const indexDay = cls === "R" ? rng.int(startDay, endDay - 30) : rng.int(startDay, endDay);
    const st = ctx.stationAlias.draw(rng);
    const young = rng.bern(p.p_young[cls]);
    const isPrp = rng.bern(p.p_index_head_prp[cls]);
    const hasCo = rng.bern(p.p_co_accused[cls]);
    const weapon = rng.bern(p.p_weapon[cls]);
    const night = rng.bern(p.p_night[cls]);
    const prior = rng.bern(p.p_prior[cls]);
    const gender = drawGender(rng);
    const age = young ? rng.int(18, 30) : rng.int(31, 65);
    const ts = indexDay * DAY + timeOfDay(ctx, rng, night ? "night" : "day");
    const leaf = isPrp ? leafInTop(ctx, rng, prp) : ctx.leafAliasNonPrp.draw(rng);
    const weaponValue = weapon ? rng.pick(WEAPONS) : null;
    const me = ctx.accused.length;
    ctx.accused.push({ cls, career: c, coAccused: false, gender, age });
    const accused = [me];
    const repeatCo: number[] = []; // AM-002-2: co-accused drawn class R (own career, index = this FIR)
    if (hasCo) {
      const k = 1 + (rng.uniform() < 0.3 ? 1 : 0);
      for (let j = 0; j < k; j++) {
        // AM-002-2 (LLD FR-002 §12): co-accused of an R career are class R with p = 0.5; of N careers stay N
        const coCls: "R" | "N" = cls === "R" && rng.bern(p.p_co_accused_repeat_of_r) ? "R" : "N";
        const cy = rng.bern(p.p_young[coCls]);
        const g = drawGender(rng);
        const a = cy ? rng.int(18, 30) : rng.int(31, 65);
        if (coCls === "R") repeatCo.push(ctx.accused.length);
        accused.push(ctx.accused.length);
        ctx.accused.push({ cls: coCls, career: c, coAccused: true, gender: g, age: a });
        co++;
      }
    }
    addFir(ctx, { kind: "index", ts, st, leaf, accused, weapon: weaponValue });
    const di = ctx.m.stations[st].distIdx;
    /** R: 1 + Poisson extra accused FIRs in (index, index + 365 d]; prior FIR 366–1095 d before (§5.3 step 4). */
    const follow = (person: number, isR: boolean, hasPrior: boolean) => {
      if (isR) {
        const k = 1 + rng.poisson(p.extra_firs_poisson);
        const limit = Math.min(ts + 365 * DAY, end);
        for (let j = 0; j < k; j++) {
          let t = 0;
          for (let tries = 0; tries < 1000; tries++) {
            const d = rng.int(Math.floor(ts / DAY), Math.floor(limit / DAY));
            t = d * DAY + timeOfDay(ctx, rng, "profile");
            if (t > ts && t <= limit) break;
            t = 0;
          }
          if (t === 0) t = Math.min(ts + 1, limit);
          addFir(ctx, { kind: "extra", ts: t, st: stationInDist(ctx, rng, di), leaf: ctx.leafAliasAll.draw(rng), accused: [person] });
        }
      }
      if (hasPrior) {
        const d = rng.int(indexDay - 1095, indexDay - 366);
        const t = d * DAY + timeOfDay(ctx, rng, "profile");
        if (t < start) priorBefore++;
        addFir(ctx, { kind: "prior", ts: t, st: stationInDist(ctx, rng, di), leaf: ctx.leafAliasAll.draw(rng), accused: [person] });
      }
    };
    follow(me, cls === "R", prior);
    for (const person of repeatCo) {
      repeat++;
      follow(person, true, rng.bern(p.p_prior.R));
    }
  }
  return { careers: P, repeat, coAccused: co, priorBeforePeriod: priorBefore };
}
