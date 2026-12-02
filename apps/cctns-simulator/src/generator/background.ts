/**
 * Background FIRs (stream `background`) with residual calibration — LLD FR-002 §5.3 step 7, D-12.
 */
import { Alias } from "./alias";
import { DAY } from "./calendar";
import { Ctx, addFir, stationInDist, timeOfDay } from "./careers";
import { TOP_HEADS } from "./masters";
import { stream } from "./prng";

export class PlanTooDenseError extends Error {}

export interface BackgroundSummary {
  planted: number;
  background: number;
  residualShares: number[];
}

export function plantBackground(ctx: Ctx): BackgroundSummary {
  const planted = ctx.firs.length;
  const nBg = ctx.N - planted;
  if (nBg < 0.2 * ctx.N) throw new PlanTooDenseError("ERROR: --firs too small for planted structure");
  const plantedLeaf = ctx.leafShares.map(() => 0);
  for (const f of ctx.firs) plantedLeaf[f.leaf]++;
  let residual = ctx.leafShares.map((s, i) => Math.max(0, s * ctx.N - plantedLeaf[i]));
  let rTot = residual.reduce((a, b) => a + b, 0);
  if (!(rTot > 0)) {
    residual = [...ctx.leafShares];
    rTot = 1;
  }
  const residualShares = residual.map((r) => r / rTot);
  const tops = TOP_HEADS as readonly string[];
  // conditioned on the district tilt: residual × tilt[d][top], renormalised per district
  const byDist = ctx.m.districts.map((d) => {
    const tilt = ctx.m.calibration.district_head_tilt[d.dist_cd] ?? {};
    return new Alias(residualShares.map((s, i) => s * (tilt[tops[ctx.leafTop[i]]] ?? 1)));
  });
  const weekAlias = new Alias(ctx.weekSeasonDays);
  const rng = stream(ctx.seed, ctx.profile, "background");
  for (let k = 0; k < nBg; k++) {
    const w = ctx.weeks[weekAlias.draw(rng)];
    const di = ctx.distAlias.draw(rng);
    const st = stationInDist(ctx, rng, di);
    const leaf = byDist[di].draw(rng);
    const day = w.startDay + rng.int(0, w.days - 1);
    addFir(ctx, { kind: "background", ts: day * DAY + timeOfDay(ctx, rng, "profile"), st, leaf, accused: [] });
  }
  return { planted, background: nBg, residualShares };
}
