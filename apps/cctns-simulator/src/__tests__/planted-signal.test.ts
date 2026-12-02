/**
 * FR-002-tests TC-026 — planted repeat-offender signal is learnable (guard for THR-MODEL-RISK).
 * Train: seed 42 --firs 60000 --profile train; holdout: seed 44 --firs 20000 --profile holdout (dry runs).
 * Seed 43 is retired for TC-026 (evaluated once before AM-002-9: precision 0.940, recall 0.613; LLD FR-002 §12).
 * Units, label and the 14 features exactly as LLD FR-010 §6.4; logistic regression fitted by IRLS (L2, C = 1 on
 * standardised features); threshold chosen per FR-010 §6.4 (time-ordered 80/20 validation, lowest threshold in
 * {0.05 … 0.95} with validation precision >= 0.85 maximising recall; refit on 100 %).
 * Pass: holdout precision >= 0.80 and recall >= 0.75 (evaluation labels from cctns_truth.repeat_offender).
 */
import { describe, expect, it } from "vitest";
import { generate } from "../generator";
import { fitLr, pr, selectThreshold, units } from "./risk-model";

describe("planted signal (TC-026)", () => {
  it("logistic regression on the FR-010 §6.4 features reaches holdout precision >= 0.80 and recall >= 0.75", () => {
    const train = units(generate({ seed: 42, firs: 60000, profile: "train" }));
    const hold = units(generate({ seed: 44, firs: 20000, profile: "holdout" }));
    const { threshold: thr } = selectThreshold(train);
    const model = fitLr(train);
    const h = pr(hold, model, thr, "truth");
    console.log(`[TC-026] train units ${train.length}, holdout units ${hold.length}, threshold ${thr}, holdout precision ${h.precision.toFixed(3)}, recall ${h.recall.toFixed(3)}`);
    expect(h.precision).toBeGreaterThanOrEqual(0.8);
    expect(h.recall).toBeGreaterThanOrEqual(0.75);
  });
});
