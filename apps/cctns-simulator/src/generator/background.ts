/**
 * Background FIRs (stream `background`) with residual calibration — LLD FR-002 §5.3 step 7, D-12.
 */
import { Alias } from "./alias";
import { DAY } from "./calendar";
import { Ctx, addFir, stationInDist, timeOfDay } from "./careers";
import { TOP_HEADS } from "./masters";
import { stream } from "./prng";

export class PlanTooDenseError extends Error {}
/** Generator exit reason (CLI exit 3), not an API error code (LLD FR-002 §12 AM-002-1). */
export class PlantedExceedsReferenceError extends Error {
  constructor(
    message: string,
    readonly leaves: string[],
  ) {
    super(message);
  }
}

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
  // AM-002-1 + AM-002-8 (LLD FR-002 §12): before residual calibration, planted FIRs per leaf must be
  // <= 0.90 × reference + 3 × sqrt(reference) (reference = expected count for this N; Poisson noise margin)
  const over = ctx.m.leaves
    .map((l, i) => ({ leaf: l.crime_head_cd, planted: plantedLeaf[i], ref: ctx.leafShares[i] * ctx.N }))
    .filter((x) => x.planted > 0.9 * x.ref + 3 * Math.sqrt(x.ref));
  if (over.length) {
    throw new PlantedExceedsReferenceError(
      `ERROR: PLANTED_EXCEEDS_REFERENCE: planted FIRs exceed 0.90 x reference + 3 x sqrt(reference) for ${over.map((x) => `${x.leaf} (planted ${x.planted}, reference ${x.ref.toFixed(1)})`).join(", ")}`,
      over.map((x) => x.leaf),
    );
  }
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
