#!/usr/bin/env node
// LLD FR-013 D-7: services/analytics/kavach_analytics/data/thresholds.json is GENERATED from
// docs/spec/ap-kavach/contracts/nfr-thresholds.yaml (model_thresholds) so the Python harness needs no YAML dependency.
// Uses the `yaml` package already in the repository (LLD FR-013 A-6).
//
//   node services/analytics/scripts/sync-thresholds.mjs            write thresholds.json
//   node services/analytics/scripts/sync-thresholds.mjs --check    exit 1 when the committed file differs (CI, TC-044)
//   ... --yaml <path> --out <path>                                 alternative input/output (tests)
//
// The per-model resolution (which THR-MODEL-* entry governs which model_name, and which metric of it is thresholded)
// follows LLD FR-013 §4.1. hotspot_kde reports PAI only (LLD §4.1 / FR-010 §7.1: "KDE: PAI only, no threshold"; the
// THR-MODEL-HOTSPOT entry names DBSCAN and K-means only).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const DEFAULT_YAML = resolve(REPO, "docs/spec/ap-kavach/contracts/nfr-thresholds.yaml");
const DEFAULT_OUT = resolve(HERE, "../kavach_analytics/data/thresholds.json");

// LLD FR-013 §4.1 families (same table as apps/kavach-api/src/evaluation/families.ts)
const MODELS = [
  { modelName: "hotspot_dbscan", family: "hotspot-holdout", thresholdId: "THR-MODEL-HOTSPOT" },
  { modelName: "hotspot_kmeans", family: "hotspot-holdout", thresholdId: "THR-MODEL-HOTSPOT" },
  { modelName: "hotspot_kde", family: "hotspot-holdout", thresholdId: "THR-MODEL-HOTSPOT", only: ["PAI"], reportOnly: true },
  { modelName: "forecast_sarima", family: "forecast-holdout", thresholdId: "THR-MODEL-FORECAST" },
  { modelName: "anomaly_iforest", family: "anomaly-holdout", thresholdId: "THR-MODEL-ANOMALY" },
  { modelName: "anomaly_poisson", family: "anomaly-holdout", thresholdId: "THR-MODEL-ANOMALY" }, // LLD FR-010 AM-010-2
  { modelName: "risk_lr", family: "risk-holdout", thresholdId: "THR-MODEL-RISK" },
  { modelName: "risk_rf", family: "risk-holdout", thresholdId: "THR-MODEL-RISK" },
  { modelName: "NL_TO_SQL", family: "llm-sealed", thresholdId: "THR-MODEL-LLM-ROUTES", only: ["EXECUTION_ACCURACY"] },
  { modelName: "HYBRID_ROUTER", family: "llm-mixed", thresholdId: "THR-MODEL-LLM-ROUTES", only: ["MIXED_BOTH_CITED"] },
];

function resolveMetric(name, spec, reportOnly) {
  if (reportOnly) return { threshold: null, rule: "report" };
  if (spec.min !== undefined) return { threshold: Number(spec.min), rule: "min" };
  if (spec.max_exclusive !== undefined) return { threshold: Number(spec.max_exclusive), rule: "max_exclusive" };
  if (spec.median_max_exclusive !== undefined) {
    // THR-MODEL-FORECAST v4: ALL row = median series MASE (< threshold) AND share of series < 1.0 >= share min;
    // every per-series row carries the same 1.0 bound (row passes iff value < 1.0)
    return {
      threshold: Number(spec.median_max_exclusive),
      rule: "median_max_exclusive",
      shareOfSeriesBelow1Min: Number(spec.share_of_series_below_1_min),
    };
  }
  if (spec.report === true) return { threshold: null, rule: "report" };
  throw new Error(`metric ${name}: no recognised bound in ${JSON.stringify(spec)}`);
}

export function build(yamlText, yamlPath = "docs/spec/ap-kavach/contracts/nfr-thresholds.yaml") {
  const doc = YAML.parse(yamlText);
  const entries = doc?.model_thresholds?.models;
  if (!Array.isArray(entries)) throw new Error("model_thresholds.models missing");
  const byId = Object.fromEntries(entries.map((e) => [e.id, e]));
  const out = {
    _generated: "by services/analytics/scripts/sync-thresholds.mjs from " + yamlPath + " — do not edit by hand",
    label: doc.model_thresholds?.evaluation_rules?.label ?? "synthetic",
    sources: {},
    models: {},
  };
  for (const id of [...new Set(MODELS.map((m) => m.thresholdId))].sort()) {
    const e = byId[id];
    if (!e) throw new Error(`${id} missing in nfr-thresholds.yaml`);
    out.sources[id] = { version: e.version, status: e.status, metrics: e.metrics, ...(e.pass_rule ? { passRule: e.pass_rule } : {}) };
  }
  for (const m of MODELS) {
    const e = byId[m.thresholdId];
    const metrics = {};
    for (const [name, spec] of Object.entries(e.metrics)) {
      if (m.only && !m.only.includes(name)) continue;
      metrics[name] = resolveMetric(name, spec ?? {}, m.reportOnly === true);
    }
    out.models[m.modelName] = { family: m.family, thresholdId: m.thresholdId, version: e.version, metrics };
  }
  return JSON.stringify(out, null, 2) + "\n";
}

function main(argv) {
  const check = argv.includes("--check");
  const arg = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const yamlPath = resolve(arg("--yaml") ?? DEFAULT_YAML);
  const outPath = resolve(arg("--out") ?? DEFAULT_OUT);
  const text = build(readFileSync(yamlPath, "utf8"));
  if (check) {
    const cur = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    if (cur !== text) {
      console.error(`thresholds.json is out of sync with ${yamlPath}: run node services/analytics/scripts/sync-thresholds.mjs`);
      return 1;
    }
    console.log(`thresholds.json in sync with nfr-thresholds.yaml (${Object.keys(JSON.parse(text).models).length} models)`);
    return 0;
  }
  writeFileSync(outPath, text);
  console.log(`wrote ${outPath}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
