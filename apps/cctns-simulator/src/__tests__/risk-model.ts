/**
 * FR-010 §6.4 risk units / features / logistic regression (IRLS) used by TC-026 and by the AM-002-9 train-only
 * design search (scripts/choose-prior.ts). Test/design tooling only — not part of the simulator runtime.
 */
import type { GenResult } from "../generator";

const DAY = 86400;
const FEATURES = ["age_18_30", "age_missing", "head_BOD", "head_PRP", "head_CAW", "head_ECO", "head_RTA", "head_OTH", "co_accused", "co_accused_count", "weapon", "night", "prior_366_1095", "prior_count_3y"];
const toSec = (ts: string) => Date.parse(ts.replace(" ", "T") + "Z") / 1000;

export interface Unit {
  t: number;
  x: number[];
  label: number; // FR-010 definition: another accused FIR within (index, index + 365 d]
  truth: number; // cctns_truth.repeat_offender membership
}

export function units(res: GenResult): Unit[] {
  const tab = (n: string) => res.tables.find((t) => t.name === n)!.rows;
  const fir = new Map(tab("t_fir_registration").map((r) => [r[0] as string, { t: toSec(r[3] as string), hour: Number((r[3] as string).slice(11, 13)) }]));
  const head = new Map(tab("t_crime_details").map((r) => [r[0] as string, { top: (r[1] as string).split("_")[0], weapon: r[4] !== null }]));
  const age = new Map(tab("t_person").map((r) => [r[0] as string, r[4] === null ? null : Number(r[4])]));
  const accByFir = new Map<string, string[]>();
  const accByPerson = new Map<string, { fir: string; t: number }[]>();
  for (const r of tab("t_fir_person")) {
    if (r[2] !== "ACC") continue;
    const f = r[0] as string;
    const p = r[1] as string;
    if (!accByFir.has(f)) accByFir.set(f, []);
    accByFir.get(f)!.push(p);
    if (!accByPerson.has(p)) accByPerson.set(p, []);
    accByPerson.get(p)!.push({ fir: f, t: fir.get(f)!.t });
  }
  const truth = new Set(tab("repeat_offender").map((r) => r[1] as string));
  const start = toSec(`${res.ctx.params.period[0]} 00:00:00`);
  const end = toSec(`${res.ctx.params.period[1]} 23:59:59`);
  const out: Unit[] = [];
  for (const [p, list] of accByPerson) {
    list.sort((a, b) => a.t - b.t);
    // first index FIR in the period: no other accused FIR of the person in the 365 days before it
    const idx = list.find((e, i) => e.t >= start && e.t <= end && !list.some((o, j) => j !== i && o.t < e.t && o.t >= e.t - 365 * DAY));
    if (!idx) continue;
    const h = head.get(idx.fir)!;
    const a = age.get(p) ?? null;
    const co = (accByFir.get(idx.fir) ?? []).length - 1;
    const hr = fir.get(idx.fir)!.hour;
    const prior3y = list.filter((o) => o.t < idx.t && o.t >= idx.t - 1095 * DAY);
    const x = [
      a !== null && a >= 18 && a <= 30 ? 1 : 0,
      a === null ? 1 : 0,
      ...["BOD", "PRP", "CAW", "ECO", "RTA", "OTH"].map((t) => (h.top === t ? 1 : 0)),
      co >= 1 ? 1 : 0,
      Math.min(co, 5),
      h.weapon ? 1 : 0,
      hr >= 22 || hr <= 5 ? 1 : 0,
      prior3y.some((o) => o.t <= idx.t - 366 * DAY) ? 1 : 0,
      Math.min(prior3y.length, 5),
    ];
    const label = list.some((o) => o.t > idx.t && o.t <= idx.t + 365 * DAY) ? 1 : 0;
    out.push({ t: idx.t, x, label, truth: truth.has(p) ? 1 : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Logistic regression by IRLS (Newton) with L2 penalty on standardised features (intercept unpenalised). */
export function fitLr(us: Unit[]) {
  const d = FEATURES.length;
  const mean = new Array(d).fill(0);
  const sd = new Array(d).fill(0);
  for (const u of us) u.x.forEach((v, j) => (mean[j] += v / us.length));
  for (const u of us) u.x.forEach((v, j) => (sd[j] += (v - mean[j]) ** 2 / us.length));
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const Z = us.map((u) => [1, ...u.x.map((v, j) => (v - mean[j]) / sd[j])]);
  const y = us.map((u) => u.label);
  const k = d + 1;
  let w = new Array(k).fill(0);
  for (let it = 0; it < 25; it++) {
    const H = Array.from({ length: k }, () => new Array(k).fill(0));
    const g = new Array(k).fill(0);
    for (let i = 0; i < Z.length; i++) {
      const z = Z[i];
      const p = 1 / (1 + Math.exp(-z.reduce((s, v, j) => s + v * w[j], 0)));
      const r = p * (1 - p);
      for (let a = 0; a < k; a++) {
        g[a] += (y[i] - p) * z[a];
        for (let b = 0; b <= a; b++) H[a][b] += r * z[a] * z[b];
      }
    }
    for (let a = 1; a < k; a++) {
      g[a] -= w[a];
      H[a][a] += 1;
    }
    for (let a = 0; a < k; a++) for (let b = a + 1; b < k; b++) H[a][b] = H[b][a];
    // solve H Δ = g (Gaussian elimination)
    const M = H.map((row, i) => [...row, g[i]]);
    for (let c = 0; c < k; c++) {
      let piv = c;
      for (let r = c + 1; r < k; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      [M[c], M[piv]] = [M[piv], M[c]];
      for (let r = 0; r < k; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let cc = c; cc <= k; cc++) M[r][cc] -= f * M[c][cc];
      }
    }
    const delta = M.map((row, i) => row[k] / row[i]);
    w = w.map((v, i) => v + delta[i]);
    if (Math.max(...delta.map(Math.abs)) < 1e-8) break;
  }
  return (x: number[]) => 1 / (1 + Math.exp(-(w[0] + x.reduce((s, v, j) => s + w[j + 1] * ((v - mean[j]) / sd[j]), 0))));
}

export function pr(us: Unit[], score: (x: number[]) => number, thr: number, key: "label" | "truth") {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const u of us) {
    const pos = score(u.x) >= thr;
    if (pos && u[key]) tp++;
    else if (pos) fp++;
    else if (u[key]) fn++;
  }
  return { precision: tp + fp ? tp / (tp + fp) : 0, recall: tp + fn ? tp / (tp + fn) : 0 };
}

/** FR-010 §6.4 threshold rule on a time-ordered 80/20 split of `train`: lowest threshold in {0.05..0.95} with
 *  validation precision >= 0.85 maximising recall (none -> maximum-precision threshold). Returns the validation metrics. */
export function selectThreshold(train: Unit[]): { threshold: number; precision: number; recall: number } {
  const cut = Math.floor(train.length * 0.8);
  const val = fitLr(train.slice(0, cut));
  let thr = -1;
  let best = { precision: 0, recall: -1 };
  let maxPrec = { thr: 0.95, p: -1, recall: 0 };
  for (let i = 5; i <= 95; i++) {
    const t = i / 100;
    const m = pr(train.slice(cut), val, t, "label");
    if (m.precision > maxPrec.p) maxPrec = { thr: t, p: m.precision, recall: m.recall };
    if (m.precision >= 0.85 && m.recall > best.recall) {
      best = m;
      thr = t;
    }
  }
  if (thr < 0) return { threshold: maxPrec.thr, precision: maxPrec.p, recall: maxPrec.recall };
  return { threshold: thr, precision: best.precision, recall: best.recall };
}

