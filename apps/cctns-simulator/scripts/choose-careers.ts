/**
 * AM-002-7 (LLD FR-002 §12): deterministic design-time search for `careers_per_fir`. The result is the largest value in
 * {0.20, 0.21, …, 0.35} for which the TRAIN profile at --seed 42 --firs 100000 (a) plants ≤ 0.65 N FIRs (AM-002-10: 0.70 N) and (b) passes
 * the AM-002-1 guard (planted per leaf ≤ 0.90 × reference). Train only; the holdout is never touched here.
 *   npx tsx apps/cctns-simulator/scripts/choose-careers.ts            # prints the table and the chosen value
 *   npx tsx apps/cctns-simulator/scripts/choose-careers.ts --check    # exit 1 unless paramsFor()'s value meets (a) and (b)
 * The search chose 0.26 (round 2, ceiling 0.65 N); AM-002-10 keeps 0.26 and raises the ceiling to 0.70 N, so --check
 * verifies the fixed value against the current ceiling instead of re-choosing.
 */
import { makeCtx, paramsFor, plantCareers } from "../src/generator/careers";
import { plantAnomalies, plantHotspots } from "../src/generator/planting";

export const PLANTED_CEILING = 0.7; // AM-002-10 (was 0.65 N in AM-002-7)

export function evaluate(cpf: number): { cpf: number; plantedShare: number; overLeaves: string[]; ok: boolean } {
  const N = 100000;
  const ctx = makeCtx(42, "train", N, { careers_per_fir: cpf });
  plantCareers(ctx);
  plantHotspots(ctx);
  plantAnomalies(ctx);
  const planted = ctx.leafShares.map(() => 0);
  for (const f of ctx.firs) planted[f.leaf]++;
  const overLeaves = ctx.m.leaves.filter((_, i) => planted[i] > 0.9 * ctx.leafShares[i] * N).map((l) => l.crime_head_cd);
  const plantedShare = ctx.firs.length / N;
  return { cpf, plantedShare, overLeaves, ok: plantedShare <= PLANTED_CEILING && overLeaves.length === 0 };
}

export function chooseCareersPerFir(log: (s: string) => void = () => undefined): number | null {
  for (let k = 35; k >= 20; k--) {
    const r = evaluate(k / 100);
    log(`careers_per_fir=${r.cpf.toFixed(2)} planted/N=${r.plantedShare.toFixed(4)} over0.9=[${r.overLeaves.join(",")}] ${r.ok ? "OK" : "no"}`);
    if (r.ok) return r.cpf;
  }
  return null;
}

if (require.main === module) {
  if (process.argv.includes("--check")) {
    const fixed = paramsFor("train").careers_per_fir;
    const r = evaluate(fixed);
    console.log(`[AM-002-7/10] careers_per_fir=${fixed} planted/N=${r.plantedShare.toFixed(4)} (ceiling ${PLANTED_CEILING}) over0.9=[${r.overLeaves.join(",")}]`);
    if (!r.ok || paramsFor("holdout").careers_per_fir !== fixed) process.exit(1);
  } else {
    const chosen = chooseCareersPerFir(console.log);
    console.log(`[AM-002-7] chosen careers_per_fir = ${chosen}`);
    if (chosen === null) process.exit(1);
  }
}
