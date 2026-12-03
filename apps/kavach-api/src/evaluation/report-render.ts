// UAT report rendering (LLD FR-013 §7.3, D-4; RFP 4.14 §2.2; AC-013-2, AC-013-5, BR-G1). The report JSON is stored in
// kavach.evaluation_run.uat_report at completion (immutable afterwards); this module renders it as json / html / pdf.
// HTML: every value HTML-escaped, inline CSS, lang="en", bilingual "English / Telugu" section headings (fixed map using
// the te strings of the eval.* keys), red "SYNTHETIC DATA" banner, metrics table with Data = "synthetic" on every row,
// forecast series as a second table sorted by value desc. PDF: English only (the generator embeds no Telugu font).
import { createPdfGenerator, type ReportTemplate } from "@puda/api-integrations";

export interface UatMetric {
  metric: string;
  seriesKey: string;
  value: number;
  baselineValue: number | null;
  baselineName?: string;
  threshold: number | null;
  passed: boolean | null;
  label: string;
}
export interface UatReport {
  reportVersion: number;
  label: string;
  title: string;
  run: { evalRunId: string; status: string; passed: boolean | null; triggeredBy: string; startedAt: string; finishedAt: string | null };
  model: { modelVersionId: string; modelName: string; version: string; modelType: string; trainingDataSha256: string | null; params?: Record<string, unknown> };
  method: string;
  datasetProvenance: {
    provenance: string;
    evalSet: { name: string; version: string; sha256: string; generatorRunId: string | null };
    generator?: Record<string, unknown> | null;
    statement: string;
  };
  metrics: UatMetric[];
  fairness: Array<{ groupDimension: string; groupValue: string; metric: string; value: number; support: number; label: string }>;
  verdict: { passed: boolean; modelStatusBefore: string; modelStatusAfter: string; transitions: string[]; shortfall: Array<Record<string, unknown>> };
  failureModes: string[];
  generatedAt: string;
}

/** English / Telugu section headings (te strings of the kavach-ui eval.* keys). */
export const HEADINGS: Readonly<Record<string, { en: string; te: string }>> = {
  run: { en: "Evaluation run", te: "మూల్యాంకన రన్" },
  model: { en: "Model version", te: "మోడల్ వెర్షన్" },
  method: { en: "Method", te: "పద్ధతి" },
  provenance: { en: "Dataset provenance", te: "డేటాసెట్ మూలం" },
  metrics: { en: "Metrics vs baseline", te: "బేస్‌లైన్‌తో కొలమానాలు" },
  series: { en: "Series", te: "శ్రేణి" },
  fairness: { en: "Fairness by group", te: "సమూహాల వారీగా న్యాయబద్ధత" },
  failureModes: { en: "Known failure modes", te: "తెలిసిన వైఫల్య రీతులు" },
  verdict: { en: "Verdict", te: "తీర్పు" },
};
const SYNTHETIC_TE = "కృత్రిమ";

export function escapeHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "—" : String(Number(v.toFixed(5))));
const result = (p: boolean | null) => (p === null ? "report only" : p ? "PASS" : "FAIL");
const h2 = (k: string) => `<h2>${escapeHtml(HEADINGS[k].en)} / <span lang="te">${escapeHtml(HEADINGS[k].te)}</span></h2>`;

function kv(rows: Array<[string, unknown]>): string {
  return `<table class="kv">${rows.map(([k, v]) => `<tr><th scope="row">${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("")}</table>`;
}

function metricRows(ms: UatMetric[]): string {
  return ms
    .map(
      (m) => `<tr><td>${escapeHtml(m.metric)}</td><td class="key">${escapeHtml(m.seriesKey)}</td><td>${fmt(m.value)}</td>`
        + `<td>${fmt(m.baselineValue)}${m.baselineName ? ` (${escapeHtml(m.baselineName)})` : ""}</td><td>${fmt(m.threshold)}</td>`
        + `<td>${escapeHtml(result(m.passed))}</td><td>${escapeHtml(m.label || "synthetic")}</td></tr>`,
    )
    .join("");
}
const METRIC_HEAD = "<tr><th>Metric</th><th>Series</th><th>Value</th><th>Baseline</th><th>Required</th><th>Result</th><th>Data</th></tr>";

export function renderHtml(r: UatReport): string {
  const all = r.metrics.filter((m) => m.seriesKey === "ALL");
  const series = r.metrics.filter((m) => m.seriesKey !== "ALL").sort((a, b) => b.value - a.value || a.seriesKey.localeCompare(b.seriesKey));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(r.title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0 auto;max-width:60rem;padding:1rem;line-height:1.5;color:#1a1a1a}
.banner{background:#b00020;color:#fff;font-weight:700;padding:.75rem 1rem;border-radius:.25rem;text-align:center}
table{border-collapse:collapse;width:100%;margin:.5rem 0}th,td{border:1px solid #ccc;padding:.25rem .5rem;text-align:left;vertical-align:top}
.key{word-break:break-all}h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:1.5rem}</style></head><body>
<div class="banner" role="note">SYNTHETIC DATA — <span lang="te">${SYNTHETIC_TE}</span>: ${escapeHtml(r.datasetProvenance?.statement ?? "")}</div>
<h1>${escapeHtml(r.title)}</h1>
${h2("run")}${kv([["Run", r.run.evalRunId], ["Status", r.run.status], ["Passed", r.run.passed], ["Triggered by", r.run.triggeredBy], ["Started", r.run.startedAt], ["Finished", r.run.finishedAt ?? "—"]])}
${h2("model")}${kv([["Model", r.model.modelName], ["Version", r.model.version], ["Type", r.model.modelType], ["Training data sha256", r.model.trainingDataSha256 ?? "—"]])}
${h2("method")}<p>${escapeHtml(r.method)}</p>
${h2("provenance")}${kv([["Provenance", r.datasetProvenance.provenance], ["Evaluation set", `${r.datasetProvenance.evalSet.name} ${r.datasetProvenance.evalSet.version}`], ["Set sha256", r.datasetProvenance.evalSet.sha256], ["Generator run", r.datasetProvenance.evalSet.generatorRunId ?? "—"], ["Generator", r.datasetProvenance.generator ? JSON.stringify(r.datasetProvenance.generator) : "—"]])}
${h2("metrics")}<table>${METRIC_HEAD}${metricRows(all)}</table>
${series.length ? `${h2("series")}<table>${METRIC_HEAD}${metricRows(series)}</table>` : ""}
${r.fairness?.length ? `${h2("fairness")}<table><tr><th>Dimension</th><th>Group</th><th>Metric</th><th>Value</th><th>Support</th><th>Data</th></tr>${r.fairness.map((f) => `<tr><td>${escapeHtml(f.groupDimension)}</td><td>${escapeHtml(f.groupValue)}</td><td>${escapeHtml(f.metric)}</td><td>${fmt(f.value)}</td><td>${escapeHtml(f.support)}</td><td>${escapeHtml(f.label || "synthetic")}</td></tr>`).join("")}</table>` : ""}
${h2("failureModes")}<ul>${(r.failureModes ?? []).map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>
${h2("verdict")}${kv([["Passed", r.verdict.passed], ["Model status before", r.verdict.modelStatusBefore], ["Model status after", r.verdict.modelStatusAfter], ["Transitions", r.verdict.transitions.join(", ") || "none"], ["Shortfall", r.verdict.shortfall.map((s) => JSON.stringify(s)).join("; ") || "none"]])}
<p><small>Generated ${escapeHtml(r.generatedAt)}. All metrics computed on synthetic data (BR-G1).</small></p></body></html>`;
}

const pdfRow = (m: UatMetric) => [m.metric, m.seriesKey, fmt(m.value), `${fmt(m.baselineValue)}${m.baselineName ? ` (${m.baselineName})` : ""}`, fmt(m.threshold), result(m.passed), m.label || "synthetic"];

export async function renderPdf(r: UatReport): Promise<Buffer> {
  const template: ReportTemplate = {
    header: { title: "UAT report", subtitle: `${r.model.modelName} ${r.model.version}`, generatedAt: r.generatedAt, referenceNumber: r.run.evalRunId },
    sections: [
      { type: "keyValue", title: "Run / model", entries: [
        { label: "Status", value: r.run.status }, { label: "Passed", value: String(r.run.passed) }, { label: "Triggered by", value: r.run.triggeredBy },
        { label: "Model", value: `${r.model.modelName} ${r.model.version} (${r.model.modelType})` }, { label: "Training data sha256", value: r.model.trainingDataSha256 ?? "-" },
      ] },
      { type: "text", title: "Method", content: r.method },
      { type: "keyValue", title: "Dataset provenance", entries: [
        { label: "Provenance", value: r.datasetProvenance.provenance },
        { label: "Evaluation set", value: `${r.datasetProvenance.evalSet.name} ${r.datasetProvenance.evalSet.version}` },
        { label: "Set sha256", value: r.datasetProvenance.evalSet.sha256 },
        { label: "Statement", value: r.datasetProvenance.statement },
      ] },
      { type: "table", title: "Metrics vs baseline", headers: ["Metric", "Series", "Value", "Baseline", "Required", "Result", "Data"],
        rows: [...r.metrics.filter((m) => m.seriesKey === "ALL"), ...r.metrics.filter((m) => m.seriesKey !== "ALL").sort((a, b) => b.value - a.value)].map(pdfRow) },
      ...(r.fairness?.length ? [{ type: "table" as const, title: "Fairness by group", headers: ["Dimension", "Group", "Metric", "Value", "Support", "Data"],
        rows: r.fairness.map((f) => [f.groupDimension, f.groupValue, f.metric, fmt(f.value), String(f.support), f.label || "synthetic"]) }] : []),
      { type: "text", title: "Known failure modes", content: (r.failureModes ?? []).map((f) => `- ${f}`).join("\n") || "-" },
      { type: "keyValue", title: "Verdict", entries: [
        { label: "Passed", value: String(r.verdict.passed) }, { label: "Status before", value: r.verdict.modelStatusBefore },
        { label: "Status after", value: r.verdict.modelStatusAfter }, { label: "Transitions", value: r.verdict.transitions.join(", ") || "none" },
      ] },
    ],
    footer: { text: "All metrics computed on synthetic data (BR-G1)", pageNumbers: true },
    watermark: "SYNTHETIC",
  };
  return createPdfGenerator().generate(template);
}
