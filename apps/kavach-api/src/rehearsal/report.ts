// Rehearsal dry-run report (LLD FR-007 §8.6; pass rules D-7.9; AC-007-3/4, AMB-11/12). Pure: verdicts + Markdown.
// Every metric is labelled `synthetic` (BR-G1): the bundle runs synthetic data only (PPB-001 open).

export interface RunRecord {
  runId: string;
  questionSet: "REHEARSAL" | "ALT_SCHEMA";
  setVersion: string;
  setSha256: string;
  dryRunNo: number | null;
  bundleCommit: string;
  imageDigests: Record<string, unknown>;
  hostProfile: Record<string, unknown>;
  baseUrl: string;
  querySchema: string | null;
  operator: string;
  installStartedAt: string | null;
  installFinishedAt: string | null;
  startedAt: string;
  finishedAt: string | null;
  itemsTotal: number | null;
  itemsFlowOk: number | null;
  answersCorrect: number | null;
}

export interface ResultRecord {
  questionId: string;
  itemId: string;
  category: string;
  scoreAnswer: number;
  scoreJustification: number;
  scorePresentation: number;
  presentationScoredBy: string | null;
  detail: { flowOk?: boolean; error?: string | null; reason?: string | null; status?: number; checks?: { schemaOnly?: boolean } };
}

export const ANSWER_PASS_RATIO = 0.9; // AMB-12 "≥ 9/10"
export const INSTALL_MAX_MS = 2 * 3600_000; // AC-007-1 / NFR-4
export const PAIR_WINDOW_MS = 48 * 3600_000; // AC-007-4

export interface RunVerdict { pass: boolean; reasons: string[]; correct: number; total: number; score: number; max: number }

export function runVerdict(run: RunRecord, results: ResultRecord[]): RunVerdict {
  const reasons: string[] = [];
  const total = results.length;
  const correct = results.filter((r) => r.scoreAnswer === 3).length;
  if (!run.finishedAt) reasons.push("run not finished");
  if (run.itemsTotal !== null && run.itemsTotal !== total) reasons.push(`items_total ${run.itemsTotal} ≠ ${total} result rows`);
  const flowFails = results.filter((r) => r.detail.flowOk !== true);
  if (flowFails.length) reasons.push(`${flowFails.length} item flow(s) did not complete (${flowFails.map((r) => r.itemId).join(", ")})`);
  if (total === 0 || correct < Math.ceil(ANSWER_PASS_RATIO * total)) reasons.push(`answers correct ${correct}/${total} < ${Math.ceil(ANSWER_PASS_RATIO * total)} (≥ 90%, AMB-12)`);
  const unscored = results.filter((r) => !r.presentationScoredBy);
  if (unscored.length) reasons.push(`presentation not scored for ${unscored.length} item(s) (AMB-12 reviewer)`);
  if (run.questionSet === "ALT_SCHEMA") {
    if (correct !== total || total !== 10) reasons.push(`ALT_SCHEMA ${correct}/${total} (10/10 required, AMB-11)`);
    const notOnly = results.filter((r) => r.detail.checks?.schemaOnly !== true);
    if (notOnly.length) reasons.push(`ALT_SCHEMA: ${notOnly.length} item(s) executed SQL outside ${run.querySchema ?? "the alternate schema"} (AT-FR007-04)`);
  }
  const score = results.reduce((s, r) => s + r.scoreAnswer + r.scoreJustification + r.scorePresentation, 0);
  return { pass: reasons.length === 0, reasons, correct, total, score, max: 5 * total };
}

const ms = (a: string | null, b: string | null) => (a && b ? Date.parse(b) - Date.parse(a) : NaN);

export interface PairVerdict { pass: boolean; reasons: string[]; installMinutes: number[]; windowHours: number }

/** D-7.9 dry-run pair: both REHEARSAL runs pass, each install < 2 h, run1.install_started_at → run2.finished_at ≤ 48 h, ALT passes. */
export function pairVerdict(r1: { run: RunRecord; v: RunVerdict }, r2: { run: RunRecord; v: RunVerdict }, alt?: { run: RunRecord; v: RunVerdict }): PairVerdict {
  const reasons: string[] = [];
  for (const [i, r] of [r1, r2].entries()) {
    if (r.run.questionSet !== "REHEARSAL") reasons.push(`run ${i + 1} is not a REHEARSAL run`);
    if (!r.v.pass) reasons.push(`run ${i + 1} failed: ${r.v.reasons.join("; ")}`);
  }
  const installMinutes = [r1, r2].map((r) => ms(r.run.installStartedAt, r.run.installFinishedAt) / 60000);
  installMinutes.forEach((m, i) => {
    if (!Number.isFinite(m)) reasons.push(`run ${i + 1}: install start/finish not recorded`);
    else if (m * 60000 >= INSTALL_MAX_MS) reasons.push(`run ${i + 1}: install took ${m.toFixed(0)} min (< 120 required, AC-007-1)`);
  });
  const window = ms(r1.run.installStartedAt, r2.run.finishedAt);
  if (!Number.isFinite(window)) reasons.push("48 h window not computable (install start of run 1 or finish of run 2 missing)");
  else if (window > PAIR_WINDOW_MS) reasons.push(`dry runs span ${(window / 3600000).toFixed(1)} h (≤ 48 h, AC-007-4)`);
  if (!alt) reasons.push("no ALT_SCHEMA run in the report (AC-007-2)");
  else if (!alt.v.pass) reasons.push(`ALT_SCHEMA failed: ${alt.v.reasons.join("; ")}`);
  return { pass: reasons.length === 0, reasons, installMinutes, windowHours: window / 3600000 };
}

function mdCell(v: unknown): string {
  return String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderRun(run: RunRecord, results: ResultRecord[], v: RunVerdict): string {
  const L: string[] = [];
  const dur = ms(run.installStartedAt, run.installFinishedAt);
  L.push(`### Run ${run.runId} — ${run.questionSet} (synthetic)`);
  L.push("");
  L.push("| Field | Value |", "|---|---|");
  L.push(`| Set | ${run.questionSet} v${run.setVersion}, sha256 \`${run.setSha256}\` |`);
  L.push(`| Dry run | ${run.dryRunNo ?? "—"} |`);
  L.push(`| Bundle commit | \`${mdCell(run.bundleCommit)}\` |`);
  L.push(`| Image digests | ${mdCell(JSON.stringify(run.imageDigests))} |`);
  L.push(`| Host profile | ${mdCell(JSON.stringify(run.hostProfile))} |`);
  L.push(`| Base URL / query schema | ${mdCell(run.baseUrl)} / ${mdCell(run.querySchema ?? "default")} |`);
  L.push(`| Operator | ${mdCell(run.operator)} |`);
  L.push(`| Install | ${run.installStartedAt ?? "—"} → ${run.installFinishedAt ?? "—"} (${Number.isFinite(dur) ? `${(dur / 60000).toFixed(0)} min` : "—"}) |`);
  L.push(`| Run | ${run.startedAt} → ${run.finishedAt ?? "—"} |`);
  L.push("");
  const cats = [...new Set(results.map((r) => r.category))];
  L.push("| Category | Items | Answers correct | Justification | Presentation | Score / max (synthetic) |", "|---|---|---|---|---|---|");
  for (const c of cats) {
    const rs = results.filter((r) => r.category === c);
    const sc = rs.reduce((s, r) => s + r.scoreAnswer + r.scoreJustification + r.scorePresentation, 0);
    L.push(`| ${c} | ${rs.length} | ${rs.filter((r) => r.scoreAnswer === 3).length} | ${rs.filter((r) => r.scoreJustification === 1).length} | ${rs.filter((r) => r.scorePresentation === 1).length} | ${sc} / ${5 * rs.length} |`);
  }
  L.push(`| **Total** | ${v.total} | ${v.correct} | ${results.filter((r) => r.scoreJustification === 1).length} | ${results.filter((r) => r.scorePresentation === 1).length} | ${v.score} / ${v.max} |`);
  L.push("");
  const failed = results.filter((r) => r.scoreAnswer !== 3 || r.detail.flowOk !== true);
  if (failed.length) {
    L.push("Failed items:", "");
    for (const r of failed) L.push(`- ${r.itemId} (${r.category}): status ${r.detail.status ?? "—"}, error ${r.detail.error ?? "—"}, reason ${r.detail.reason ?? "—"}${r.detail.flowOk === true ? "" : ", flow not completed"}`);
    L.push("");
  }
  L.push(`Verdict (synthetic): **${v.pass ? "PASS" : "FAIL"}**${v.pass ? "" : ` — ${v.reasons.join("; ")}`}`);
  return L.join("\n");
}

export function renderReport(runs: Array<{ run: RunRecord; results: ResultRecord[]; v: RunVerdict }>, pair: PairVerdict | null, generatedAt: string): string {
  const L: string[] = [];
  L.push("# KAVACH rehearsal dry-run report (synthetic data)");
  L.push("");
  L.push(`Generated ${generatedAt} by \`rehearsal report\` (LLD FR-007 §8.6). Data: synthetic only (BR-G1, PPB-001 open). Rubric: answer 3 + justification 1 (automatic) + presentation 1 (human reviewer).`);
  L.push("");
  for (const r of runs) {
    L.push(renderRun(r.run, r.results, r.v));
    L.push("");
  }
  if (pair) {
    L.push("## Dry-run pair (AC-007-4)");
    L.push("");
    L.push(`- Install durations: ${pair.installMinutes.map((m) => (Number.isFinite(m) ? `${m.toFixed(0)} min` : "—")).join(", ")} (each < 120 min)`);
    L.push(`- Window run 1 install start → run 2 finish: ${Number.isFinite(pair.windowHours) ? `${pair.windowHours.toFixed(1)} h` : "—"} (≤ 48 h)`);
    L.push(`- Overall (synthetic): **${pair.pass ? "PASS" : "FAIL"}**${pair.pass ? "" : ` — ${pair.reasons.join("; ")}`}`);
    L.push("");
  }
  return L.join("\n");
}
