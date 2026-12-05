// Rehearsal file I/O (LLD FR-007 §8.1, §8.3 steps 1 and 6, §8.5): run-dir files written by install.sh, the set files
// (eval/sets/rehearsal.v1.json, alt-schema.v1.json) and their mapping onto kavach.eval_question, the presentation CSV.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Category, ItemKind, RehearsalExpected } from "./score";

export type RehearsalSetName = "REHEARSAL" | "ALT_SCHEMA";

export interface RunDirInfo {
  bundleCommit: string;
  installStartedAt: string | null;
  installFinishedAt: string | null;
  dryRunNo: number | null;
  imageDigests: Record<string, unknown>;
  hostProfile: Record<string, unknown>;
}

function readJson(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** §8.3 step 1: bundle.json, image-digests.json, host-profile.json; missing → {} / commit "unknown". */
export function readRunDir(dir: string): RunDirInfo {
  const bundle = readJson(path.join(dir, "bundle.json")) ?? {};
  const s = (v: unknown) => (typeof v === "string" && v ? v : null);
  const n = Number(bundle.dryRunNo);
  return {
    bundleCommit: s(bundle.commit) ?? "unknown",
    installStartedAt: s(bundle.installStartedAt),
    installFinishedAt: s(bundle.installFinishedAt),
    dryRunNo: n === 1 || n === 2 ? n : null,
    imageDigests: readJson(path.join(dir, "image-digests.json")) ?? {},
    hostProfile: readJson(path.join(dir, "host-profile.json")) ?? {},
  };
}

export interface SetItem {
  id: string;
  category: Category;
  language: "en" | "te";
  question: string;
  kind: ItemKind;
  expected_sql?: string | null;
  expected: Omit<RehearsalExpected, "category" | "kind"> | null;
}

export interface SetFile {
  version: number;
  status?: "draft" | "frozen";
  dataset?: Record<string, unknown>;
  review?: Record<string, unknown>;
  items: SetItem[];
}

export const SET_MINIMUMS: Record<Category, number> = { COUNT: 10, TREND: 8, JOIN: 8, TELUGU: 8, DOCS: 5, MIXED: 5, IMAGE: 6 };
export const KIND_OF: Record<Category, ItemKind> = { COUNT: "rows", TREND: "rows", JOIN: "rows", TELUGU: "rows", DOCS: "docs", MIXED: "mixed", IMAGE: "image" };

export class SetNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetNotReady";
  }
}

export function readSetFile(file: string): SetFile {
  if (!existsSync(file)) throw new SetNotReady(`set file missing: ${path.basename(file)}`);
  const v = JSON.parse(readFileSync(file, "utf8")) as SetFile;
  if (!v || !Array.isArray(v.items) || typeof v.version !== "number") throw new Error(`${path.basename(file)}: not {version, items[]}`);
  return v;
}

/** Shape problems of a set file (TC-007-14); [] = well-formed. Expected answers are checked by frozenProblems. */
export function shapeProblems(set: RehearsalSetName, f: SetFile): string[] {
  const p: string[] = [];
  const ids = new Set<string>();
  for (const it of f.items) {
    if (!it.id || ids.has(it.id)) p.push(`duplicate or empty id ${it.id}`);
    ids.add(it.id);
    if (!(it.category in KIND_OF)) p.push(`${it.id}: unknown category ${it.category}`);
    else if (KIND_OF[it.category] !== it.kind) p.push(`${it.id}: category ${it.category} needs kind ${KIND_OF[it.category]}`);
    if (it.language !== "en" && it.language !== "te") p.push(`${it.id}: language`);
    if (!it.question || it.question.length < 3) p.push(`${it.id}: question`);
    if ((it.kind === "rows" || it.kind === "mixed") && !it.expected_sql) p.push(`${it.id}: rows item without expected_sql`);
    if (it.category === "TELUGU" && it.language !== "te") p.push(`${it.id}: TELUGU item must be language te`);
  }
  if (set === "REHEARSAL") {
    if (f.items.length < 50) p.push(`REHEARSAL: ${f.items.length} items (>= 50 required, AC-007-3)`);
    for (const [c, min] of Object.entries(SET_MINIMUMS)) {
      const n = f.items.filter((i) => i.category === c).length;
      if (n < min) p.push(`REHEARSAL: category ${c} has ${n} items (>= ${min})`);
    }
  } else {
    if (f.items.length !== 10) p.push(`ALT_SCHEMA: ${f.items.length} items (exactly 10, LLD FR-007 §7)`);
    if (f.items.filter((i) => i.language === "te").length < 2) p.push("ALT_SCHEMA: fewer than 2 Telugu items");
    if (f.items.filter((i) => /\bjoin\b/i.test(i.expected_sql ?? "")).length < 3) p.push("ALT_SCHEMA: fewer than 3 join questions");
    if (f.items.some((i) => i.kind !== "rows")) p.push("ALT_SCHEMA: rows items only");
  }
  return p;
}

/** Problems that keep a set from being run (exit 4): expected answers missing, fixture files missing, status draft. */
export function frozenProblems(f: SetFile, fixturesDir: string): string[] {
  const p: string[] = [];
  if (f.status !== "frozen") p.push(`set status is '${f.status ?? "unset"}' (must be 'frozen' with every expected answer computed/reviewed)`);
  for (const it of f.items) {
    const e = it.expected;
    if (!e) { p.push(`${it.id}: no expected answer`); continue; }
    if ((it.kind === "rows" || it.kind === "mixed") && !(Array.isArray(e.columns) && Array.isArray(e.rows))) p.push(`${it.id}: expected rows not computed`);
    if ((it.kind === "docs" || it.kind === "mixed") && !(e.documents && e.documents.length > 0)) p.push(`${it.id}: expected documents missing`);
    if (it.kind === "image") {
      if (!e.file) p.push(`${it.id}: image file not named`);
      else if (!existsSync(path.join(fixturesDir, e.file))) p.push(`${it.id}: image file ${e.file} not under ${fixturesDir}`);
    }
  }
  return p;
}

/** §8.1 mapping of a set item onto kavach.eval_question columns. */
export function toEvalRow(it: SetItem): { language: "en" | "te"; question: string; expected_sql: string | null; expected_result: Record<string, unknown>; expects_docs: boolean; scope_paths: string[] } {
  return {
    language: it.language,
    question: it.question,
    expected_sql: it.expected_sql ?? null,
    expected_result: { category: it.category, kind: it.kind, ...(it.expected ?? {}) },
    expects_docs: it.kind === "docs" || it.kind === "mixed",
    scope_paths: ["ap"],
  };
}

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** RFC 4180 field quoting. */
function csvField(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const PRESENTATION_HEADER = ["question_id", "id", "category", "question", "answer_text", "score"];

export function presentationCsv(rows: Array<{ questionId: string; id: string; category: string; question: string; answerText: string }>): string {
  const lines = [PRESENTATION_HEADER.join(",")];
  for (const r of rows) lines.push([r.questionId, r.id, r.category, r.question, r.answerText, ""].map(csvField).join(","));
  return `${lines.join("\n")}\n`;
}

/** RFC 4180 parse (quoted fields, embedded commas/newlines/quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let f = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') inQ = false; else f += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { row.push(f); f = ""; } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(f); f = "";
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
    } else f += c;
  }
  if (f !== "" || row.length) { row.push(f); if (row.some((x) => x !== "")) rows.push(row); }
  return rows;
}

/** §8.5: rows {questionId, score}; blank or invalid scores → error listing the rows (exit 2, nothing written). */
export function parsePresentationCsv(text: string): { rows: Array<{ questionId: string; score: 0 | 1 }>; problems: string[] } {
  const all = parseCsv(text);
  const header = all.shift() ?? [];
  const qi = header.indexOf("question_id");
  const si = header.indexOf("score");
  if (qi < 0 || si < 0) return { rows: [], problems: ["header must contain question_id and score"] };
  const rows: Array<{ questionId: string; score: 0 | 1 }> = [];
  const problems: string[] = [];
  all.forEach((r, n) => {
    const s = (r[si] ?? "").trim();
    if (s !== "0" && s !== "1") problems.push(`row ${n + 2} (${r[qi] ?? "?"}): score '${s}' is not 0 or 1`);
    else rows.push({ questionId: (r[qi] ?? "").trim(), score: s === "1" ? 1 : 0 });
  });
  return { rows, problems };
}
