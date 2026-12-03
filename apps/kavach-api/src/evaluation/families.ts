// Evaluation-set families, baselines and the per-row pass rule (LLD FR-013 §4.1, D-5, D-7, D-8). The same table as
// services/analytics/kavach_analytics/eval_sets.py. Thresholds come from services/analytics/kavach_analytics/data/
// thresholds.json, generated from contracts/nfr-thresholds.yaml by services/analytics/scripts/sync-thresholds.mjs.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type ModelType = "CLASSIFIER" | "CLUSTERING" | "FORECAST" | "ANOMALY" | "LLM_ROUTE";
export type MetricName =
  | "PRECISION" | "RECALL" | "AUC" | "FPR" | "PRECISION_TOP_DECILE" | "PAI" | "MASE" | "EXECUTION_ACCURACY" | "MIXED_BOTH_CITED";

export const FAMILY_OF: Readonly<Record<string, string>> = {
  hotspot_dbscan: "hotspot-holdout",
  hotspot_kmeans: "hotspot-holdout",
  hotspot_kde: "hotspot-holdout",
  forecast_sarima: "forecast-holdout",
  anomaly_iforest: "anomaly-holdout",
  anomaly_poisson: "anomaly-holdout", // LLD FR-010 AM-010-2
  risk_lr: "risk-holdout",
  risk_rf: "risk-holdout",
  NL_TO_SQL: "llm-sealed",
  HYBRID_ROUTER: "llm-mixed",
};

/** The 7 analytics models the CI gate requires (LLD §5.1 `--ci`). */
export const ANALYTICS_MODELS = ["hotspot_dbscan", "hotspot_kmeans", "hotspot_kde", "forecast_sarima", "anomaly_iforest", "anomaly_poisson", "risk_lr", "risk_rf"];

/** LLD §7.1 baselineName per family. */
export const BASELINE_NAME: Readonly<Record<string, string>> = {
  "hotspot-holdout": "last-period hotspots",
  "forecast-holdout": "seasonal-naive (same week last year)",
  "anomaly-holdout": "z-score > 3",
  "risk-holdout": "majority class / prior-FIR rule (better of)",
  "llm-sealed": "previous prompt version",
  "llm-mixed": "previous prompt version",
};

export const SPLIT_RULE_LLM: Readonly<Record<string, string>> = {
  "llm-sealed": "Sealed set: never used for prompt tuning (TUNING set is separate); evaluated as a whole.",
  "llm-mixed": "Fixed mixed set of 10 questions requiring a SQL fact and a document citation.",
};

export function familyOf(modelName: string): string | null {
  return Object.prototype.hasOwnProperty.call(FAMILY_OF, modelName) ? FAMILY_OF[modelName] : null;
}

/** D-8: MASE passes iff value < threshold (max exclusive); every other metric iff value ≥ threshold; NULL → report-only. */
export function metricPassed(metric: string, value: number, threshold: number | null | undefined): boolean | null {
  if (threshold === null || threshold === undefined) return null;
  return metric === "MASE" ? value < threshold : value >= threshold;
}

export interface ThresholdSpec {
  threshold: number | null;
  rule: "min" | "max_exclusive" | "median_max_exclusive" | "report";
  shareOfSeriesBelow1Min?: number;
}
export interface ThresholdsFile {
  models: Record<string, { family: string; thresholdId: string; version: number; metrics: Record<string, ThresholdSpec> }>;
}

const THRESHOLDS_REL = path.join("services", "analytics", "kavach_analytics", "data", "thresholds.json");

/** Repository-relative thresholds.json, found from src/ (tsx) or dist/src/ (compiled). */
export function thresholdsPath(): string {
  for (const up of ["../../../..", "../../../../.."]) {
    const p = path.resolve(__dirname, up, THRESHOLDS_REL);
    if (existsSync(p)) return p;
  }
  throw new Error(`thresholds.json not found (${THRESHOLDS_REL}); run node services/analytics/scripts/sync-thresholds.mjs`);
}

let cached: ThresholdsFile | null = null;
export function loadThresholds(file?: string): ThresholdsFile {
  if (!file && cached) return cached;
  const t = JSON.parse(readFileSync(file ?? thresholdsPath(), "utf8")) as ThresholdsFile;
  if (!t || typeof t !== "object" || !t.models) throw new Error("thresholds.json: models missing");
  if (!file) cached = t;
  return t;
}

/** Threshold of one metric of one model (null = report-only; throws when the model/metric is unknown). */
export function thresholdFor(modelName: string, metric: string, t: ThresholdsFile = loadThresholds()): number | null {
  const m = t.models[modelName];
  if (!m) throw new Error(`thresholds.json: no entry for model ${modelName}`);
  const spec = m.metrics[metric];
  if (!spec) throw new Error(`thresholds.json: ${modelName} has no metric ${metric}`);
  return spec.threshold;
}
