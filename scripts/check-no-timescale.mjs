#!/usr/bin/env node
/**
 * AM-CLOUDSQL-NOTSDB (2026-12-08; supersedes the AC-015-3 "Apache-2 edition only" check): AP KAVACH runs on stock
 * PostgreSQL 15 (Google Cloud SQL), which has no TimescaleDB. No TimescaleDB feature may be used anywhere — neither the
 * Apache-2 functions the project used before (create_hypertable, time_bucket) nor any TSL feature (continuous
 * aggregates, compression, retention/reorder policies, jobs) nor the extension / its settings / its catalog.
 *
 * Usage: node scripts/check-no-timescale.mjs [path …]
 *   Default scan set: apps/kavach-api/{migrations,migrations-grants,scripts,src}, docs/spec/ap-kavach/data-model/*.sql,
 *   services/analytics/**\/*.{py,sql,sh}, deploy/kavach-db/Dockerfile, deploy/kavach-demo/**\/*.{yml,yaml,sh,sql}.
 *   Explicit paths replace the default set (tests).
 * Whole-line comments (-- // # * /*) are prose and are not scanned. A code line that must name a forbidden token (e.g. a
 * test asserting its ABSENCE) carries the marker `check-no-timescale: allow`. Any other hit (case-insensitive) → exit 1
 * with file:line. Exit 2 when a default root is missing (no vacuous pass).
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", "dist", ".git", "__pycache__", ".venv", "venv", ".pytest_cache"]);
export const ALLOW_MARKER = "check-no-timescale: allow";
const COMMENT_LINE = /^\s*(--|\/\/|#|\*|\/\*)/;

export const FORBIDDEN = [
  /\btimescaledb\b/i, // extension name, timescaledb.* settings, packages, shared_preload_libraries
  /_timescaledb_/i, // internal catalog schemas
  /timescaledb_information/i,
  /\bcreate_hypertable\b/i,
  /\bcreate_distributed_hypertable\b/i,
  /\btime_bucket(_gapfill|_ng)?\s*\(/i,
  /\b(show|drop)_chunks\b/i,
  /\bcompress_chunk\b/i,
  /\badd_(continuous_aggregate|compression|retention|reorder)_policy\b/i,
  /\badd_job\b/i,
  /\b(first|last|locf|interpolate)\s*\([^)]*,\s*registered_at_utc\b/i, // hyperfunctions on the time column
];

const DEFAULT_ROOTS = [
  { dir: "apps/kavach-api/migrations", exts: [".sql"], recursive: true },
  { dir: "apps/kavach-api/migrations-grants", exts: [".sql"], recursive: true },
  { dir: "apps/kavach-api/scripts", exts: [".ts", ".sql"], recursive: true },
  { dir: "apps/kavach-api/src", exts: [".ts"], recursive: true },
  { dir: "docs/spec/ap-kavach/data-model", exts: [".sql"], recursive: false },
  { dir: "services/analytics", exts: [".py", ".sql", ".sh"], recursive: true },
  { dir: "deploy/kavach-db", exts: [""], recursive: false },
  { dir: "deploy/kavach-demo", exts: [".yml", ".yaml", ".sh", ".sql"], recursive: true },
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
    if (line.includes(ALLOW_MARKER) || COMMENT_LINE.test(line)) return;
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
      if (statSync(abs).isDirectory()) walk(abs, [".sql", ".py", ".ts", ".sh", ".yml", ".yaml"], true, files);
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
    console.error(`check-no-timescale: ${e.message}`);
    process.exit(2);
  }
  const hits = files.flatMap(scanFile);
  if (hits.length) {
    for (const h of hits) console.error(`${path.relative(ROOT, h.file)}:${h.line}: TimescaleDB feature /${h.pattern}/ — ${h.text}`);
    console.error(`check-no-timescale: ${hits.length} TimescaleDB use(s); stock PostgreSQL 15 / Cloud SQL only (AM-CLOUDSQL-NOTSDB)`);
    process.exit(1);
  }
  console.log(`check-no-timescale: OK — ${files.length} files scanned, no TimescaleDB feature (extension, hypertables, time_bucket, TSL policies/jobs/aggregates)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
