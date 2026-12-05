#!/usr/bin/env node
/**
 * AC-015-3 / AT-FR015-16 (LLD FR-015 WP-8): no TimescaleDB TSL (Timescale-licence) feature is used anywhere.
 *
 * Usage: node scripts/check-timescale-apache.mjs [path …]
 *   Default scan set (LLD FR-015 WP-8): apps/kavach-api/migrations/**\/*.sql, docs/spec/ap-kavach/data-model/*.sql,
 *   services/analytics/**\/*.{py,sql}, apps/kavach-api/src/**\/*.ts. Explicit paths replace the default set (tests).
 * Any hit (case-insensitive) → exit 1 with file:line. Exit 2 when a default root is missing (no vacuous pass).
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", "dist", ".git", "__pycache__", ".venv", "venv", ".pytest_cache"]);

export const FORBIDDEN = [
  /timescaledb\.continuous/i,
  /add_continuous_aggregate_policy/i,
  /add_compression_policy/i,
  /compress_chunk/i,
  /add_retention_policy/i,
  /add_reorder_policy/i,
  /\badd_job\b/i,
  /timescaledb\.license\s*=\s*'?timescale'?/i,
];

const DEFAULT_ROOTS = [
  { dir: "apps/kavach-api/migrations", exts: [".sql"], recursive: true },
  { dir: "docs/spec/ap-kavach/data-model", exts: [".sql"], recursive: false },
  { dir: "services/analytics", exts: [".py", ".sql"], recursive: true },
  { dir: "apps/kavach-api/src", exts: [".ts"], recursive: true },
];

function walk(dir, exts, recursive, out) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (recursive) walk(p, exts, recursive, out);
    } else if (exts.includes(path.extname(name))) out.push(p);
  }
}

export function scanFile(file) {
  const hits = [];
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    for (const re of FORBIDDEN) if (re.test(line)) hits.push({ file, line: i + 1, pattern: re.source, text: line.trim() });
  });
  return hits;
}

export function collect(paths) {
  const files = [];
  if (paths.length === 0) {
    for (const r of DEFAULT_ROOTS) {
      const abs = path.join(ROOT, r.dir);
      if (!existsSync(abs)) throw new Error(`scan root missing: ${r.dir}`);
      walk(abs, r.exts, r.recursive, files);
    }
  } else {
    for (const p of paths) {
      const abs = path.resolve(p);
      if (!existsSync(abs)) throw new Error(`path missing: ${p}`);
      if (statSync(abs).isDirectory()) walk(abs, [".sql", ".py", ".ts"], true, files);
      else files.push(abs);
    }
  }
  return files;
}

function main() {
  let files;
  try {
    files = collect(process.argv.slice(2));
  } catch (e) {
    console.error(`check-timescale-apache: ${e.message}`);
    process.exit(2);
  }
  const hits = files.flatMap(scanFile);
  if (hits.length) {
    for (const h of hits) console.error(`${path.relative(ROOT, h.file)}:${h.line}: TSL feature /${h.pattern}/ — ${h.text}`);
    console.error(`check-timescale-apache: ${hits.length} Timescale-licence feature use(s); Apache-2 edition only (AC-015-3)`);
    process.exit(1);
  }
  console.log(`check-timescale-apache: OK — ${files.length} files scanned, no TSL feature (continuous aggregates, compression, retention/reorder policies, jobs, license=timescale)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
