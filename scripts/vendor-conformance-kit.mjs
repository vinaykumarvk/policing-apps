#!/usr/bin/env node
// ADR-006 D-P6-1 / R-P6-5 / G-P6-006 (kit contract §5): vendors tools/platform-conformance-kit into an external repo.
//   node scripts/vendor-conformance-kit.mjs <repo-dir>
// Replaces <repo-dir>/.platform-conformance/ with the kit minus test/ and node_modules/, then writes
// .platform-conformance/SHA256SUMS (`shasum -a 256` format, sorted by path in byte order, every other vendored file).
// Re-running it on an unchanged kit produces byte-identical output; a tampered or stale copy is replaced wholesale.
// External CI then runs `npm ci` inside .platform-conformance/ and
// `node .platform-conformance/run.mjs --manifest platform-conformance.yaml`.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const KIT_DIR = join(ROOT, "tools/platform-conformance-kit");
export const VENDOR_DIR = ".platform-conformance";
const SKIP_TOP = new Set(["node_modules", "test"]);

/** Kit files to vendor, posix-relative, sorted by path (byte order). */
export function kitFiles(kitDir = KIT_DIR) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && SKIP_TOP.has(e.name)) continue;
      if (e.isDirectory()) walk(join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk(kitDir, "");
  if (out.includes("SHA256SUMS")) throw new Error("the kit must not contain a top-level SHA256SUMS");
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function vendor(repoDir, kitDir = KIT_DIR) {
  const repo = resolve(repoDir);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`not a directory: ${repoDir}`);
  if (!existsSync(join(kitDir, "run.mjs"))) throw new Error(`kit not found at ${kitDir}`);
  const files = kitFiles(kitDir);
  const target = join(repo, VENDOR_DIR);
  const staging = join(repo, `${VENDOR_DIR}.staging-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  const sums = [];
  for (const rel of files) {
    const src = join(kitDir, ...rel.split("/"));
    const dst = join(staging, ...rel.split("/"));
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    sums.push(`${createHash("sha256").update(readFileSync(src)).digest("hex")}  ${rel}`);
  }
  writeFileSync(join(staging, "SHA256SUMS"), `${sums.join("\n")}\n`);
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  return { target, files: files.length, version: readFileSync(join(kitDir, "VERSION"), "utf8").trim() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoDir = process.argv[2];
  if (!repoDir || process.argv.length > 3) {
    console.error("usage: node scripts/vendor-conformance-kit.mjs <repo-dir>");
    process.exit(2);
  }
  try {
    const r = vendor(repoDir);
    console.log(`vendored platform-conformance-kit ${r.version} (${r.files} files + SHA256SUMS) into ${r.target}`);
  } catch (e) {
    console.error(`vendor-conformance-kit: ${e.message}`);
    process.exit(1);
  }
}
