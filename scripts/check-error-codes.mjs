#!/usr/bin/env node
/**
 * TG-ERROR-CLOSURE (docs/spec/ap-kavach/contracts/testing-contract.yaml):
 * every UPPER_SNAKE error-code literal that new code emits must exist in contracts/error-taxonomy.yaml.
 *
 * Usage: node scripts/check-error-codes.mjs <path>... (files or directories; absent paths are reported and skipped,
 *        as common_verification.error_closure lists the paths "that exist at the time")
 *
 * What counts as "emitting" a code:
 *   TS/JS  sendError(...), send4xx/send5xx(...), raise(...) / raise*Error(...), new *Error(...),
 *          and object literals `error: "CODE"` / `code: "CODE"` — every UPPER_SNAKE string literal in those spots.
 *   SQL    RAISE EXCEPTION 'CODE' / 'CODE: detail' / 'CODE %' (the leading token).
 *   Python raise *(..."CODE"...), HTTPException(... "CODE" ...), {"error": "CODE"}.
 * Exit 1 with file:line for every unknown code; exit 2 on usage errors.
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAXONOMY = path.join(ROOT, "docs/spec/ap-kavach/contracts/error-taxonomy.yaml");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git", "__pycache__", ".venv", "venv"]);
const EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".sql", ".py"]);

/** Codes declared in the taxonomy: `code: X` entries, `ERR-X` ids and reason codes. */
function loadTaxonomy() {
  const text = readFileSync(TAXONOMY, "utf8");
  const codes = new Set();
  for (const m of text.matchAll(/^\s*(?:-\s*)?code:\s*["']?([A-Z][A-Z0-9_]*)["']?\s*$/gm)) codes.add(m[1]);
  for (const m of text.matchAll(/\bid:\s*ERR-([A-Z][A-Z0-9_]*)/g)) codes.add(m[1]);
  for (const m of text.matchAll(/\bcode:\s*([A-Z][A-Z0-9_]*)\s*[,}]/g)) codes.add(m[1]);
  // reason_codes.reasons: `PARENT: [SUB_A, SUB_B]` (sub-codes carried in reason / DLQ error_message — REASON-CODES)
  const reasons = /^reason_codes:\n([\s\S]*?)^\S/m.exec(text);
  if (reasons) {
    for (const m of reasons[1].matchAll(/^\s+[A-Z][A-Z0-9_]*:\s*\[([^\]]*)\]/gm)) {
      for (const c of m[1].split(",").map((s) => s.trim())) if (/^[A-Z][A-Z0-9_]*$/.test(c)) codes.add(c);
    }
  }
  // CCTNS crime-head codes are reference data (apps/cctns-simulator/data/crime-heads.json, LLD FR-002 §4.3), carried as
  // `{code: "PRP_THF"}` in FR-014 reasons; accept exactly the declared codes, nothing pattern-based (P19 E-4).
  try {
    const heads = JSON.parse(readFileSync(path.join(ROOT, "apps/cctns-simulator/data/crime-heads.json"), "utf8"));
    for (const k of Object.keys(heads)) if (Array.isArray(heads[k])) for (const h of heads[k]) if (h && typeof h.crime_head_cd === "string") codes.add(h.crime_head_cd);
  } catch { /* dictionary absent: no data codes accepted */ }
  if (codes.size === 0) throw new Error(`no codes parsed from ${TAXONOMY}`);
  return codes;
}

function walk(p, out) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const e of readdirSync(p)) if (!SKIP_DIRS.has(e)) walk(path.join(p, e), out);
  } else if (EXTS.has(path.extname(p))) out.push(p);
}

const SNAKE = /["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g;
const TS_CALL = /\b(?:sendError|send[45]\d\d|send[45]xx|raise|raise\w*Error|new\s+\w*Error|HTTPException)\s*\(/g;
const TS_FIELD = /\b(?:error|code|errorCode)["']?\s*[:=]\s*["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g;
const SQL_RAISE = /RAISE\s+EXCEPTION\s+'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)/gi;

/** Text of a call's argument list starting at `start` (index just after the opening parenthesis). */
function argsAt(text, start) {
  let depth = 1;
  let i = start;
  for (; i < text.length && depth > 0; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
  }
  return text.slice(start, i - 1);
}

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function scan(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const ext = path.extname(file);
  if (ext === ".sql") {
    for (const m of text.matchAll(SQL_RAISE)) found.push({ code: m[1].toUpperCase(), line: lineOf(text, m.index) });
    return found;
  }
  for (const m of text.matchAll(TS_CALL)) {
    const args = argsAt(text, m.index + m[0].length);
    for (const c of args.matchAll(SNAKE)) found.push({ code: c[1], line: lineOf(text, m.index) });
  }
  for (const m of text.matchAll(TS_FIELD)) found.push({ code: m[1], line: lineOf(text, m.index) });
  return found;
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("usage: node scripts/check-error-codes.mjs <path>...");
  process.exit(2);
}

const known = loadTaxonomy();
const files = [];
for (const a of args) {
  const p = path.resolve(ROOT, a);
  if (!existsSync(p)) {
    console.log(`skip (absent): ${a}`);
    continue;
  }
  walk(p, files);
}

const unknown = [];
let emitted = 0;
for (const f of files) {
  for (const { code, line } of scan(f)) {
    emitted++;
    if (!known.has(code)) unknown.push(`${path.relative(ROOT, f)}:${line}  ${code}`);
  }
}

if (unknown.length) {
  console.error(`TG-ERROR-CLOSURE FAILED: ${unknown.length} code literal(s) not in error-taxonomy.yaml`);
  for (const u of unknown) console.error(`  ${u}`);
  process.exit(1);
}
console.log(`TG-ERROR-CLOSURE ok: ${files.length} file(s), ${emitted} emitted code literal(s), all in error-taxonomy.yaml (${known.size} codes)`);
