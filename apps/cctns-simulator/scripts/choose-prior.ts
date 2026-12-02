/**
 * AM-002-9 (LLD FR-002 §12): train-only design search for p(prior 366–1095 d | R).
 * Smallest value in {0.80, 0.85, 0.90, 0.95} for which time-ordered 80/20 validation WITHIN the train profile
 * (seed 42 / 60 000, FR-010 §6.4 threshold rule) reaches recall >= 0.80 at precision >= 0.85. If none does, the search
 * is repeated once with R extra FIRs 1 + Poisson(1.0). The holdout profile is never generated here.
 *   npx tsx apps/cctns-simulator/scripts/choose-prior.ts
 */
import { generate } from "../src/generator";
import { paramsFor } from "../src/generator/careers";
import { selectThreshold, units } from "../src/__tests__/risk-model";

export function searchPrior(log: (s: string) => void = console.log): { prior: number; extra: number; precision: number; recall: number } | null {
  for (const extra of [0.6, 1.0]) {
    for (const prior of [0.8, 0.85, 0.9, 0.95]) {
      const base = paramsFor("train");
      const res = generate({ seed: 42, firs: 60000, profile: "train", overrides: { p_prior: { R: prior, N: base.p_prior.N }, extra_firs_poisson: extra } });
      const s = selectThreshold(units(res));
      const ok = s.precision >= 0.85 && s.recall >= 0.8;
      log(`extra=1+Poisson(${extra}) p_prior.R=${prior.toFixed(2)} train-CV threshold=${s.threshold} precision=${s.precision.toFixed(3)} recall=${s.recall.toFixed(3)} ${ok ? "OK" : "no"}`);
      if (ok) return { prior, extra, precision: s.precision, recall: s.recall };
    }
  }
  return null;
}

if (require.main === module) {
  const r = searchPrior();
  console.log(`[AM-002-9] chosen: ${r ? JSON.stringify(r) : "none"}`);
  if (!r) process.exit(1);
}
