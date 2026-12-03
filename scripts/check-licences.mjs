#!/usr/bin/env node
/**
 * TG-LICENCE (docs/spec/ap-kavach/contracts/testing-contract.yaml; BR-G3; dependency-register DEP-POLICY).
 *
 *   npm run check:licences [-- <workspace dir>...]
 *
 * 1. license-checker (DEP-NPM-LICENSE-CHECKER) reports the licence of every installed npm package.
 * 2. The production dependency closure (dependencies + peerDependencies + optionalDependencies, transitively,
 *    resolved through package-lock.json the way Node resolves them) of the AP KAVACH workspaces is computed.
 *    Default workspaces = those of packages/ai-signoff, apps/kavach-api, apps/kavach-ui, apps/cctns-simulator
 *    that exist; pre-existing apps are out of scope (dependency-register existing_dependencies_note).
 * 3. Every package in that closure must carry a licence from DEP-POLICY allow_list_linked (+ allow_list_fonts,
 *    OFL-1.1 only for @fontsource/* font packages, CC0-1.0 only for sprite asset packages). A package reporting
 *    UNKNOWN, no licence, a guessed licence (trailing "*") or anything else FAILS (Gate C F-010).
 *    SPDX "A OR B" passes when one alternative is allowed; "A AND B" needs all.
 * 4. When services/analytics exists, pip-licenses runs there with the contract's --allow-only list.
 * Exit 1 on any violation, listing name@version and licence.
 */
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

const ALLOW_LINKED = [
  "MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "PostgreSQL", "0BSD", "BlueOak-1.0.0", "Zlib", "Python-2.0", "MPL-2.0",
  "LGPL-2.1-only", "LGPL-2.1-or-later", "LGPL-3.0-only", "LGPL-3.0-or-later",
];
const FONT_ONLY = { "OFL-1.1": (name) => name.startsWith("@fontsource/"), "CC0-1.0": (name) => /sprite/i.test(name) };
const PIP_ALLOW = "MIT;BSD;Apache;PostgreSQL;ISC;Python Software Foundation;Mozilla Public License 2.0;GNU Lesser General Public License";
const DEFAULT_WORKSPACES = ["packages/ai-signoff", "apps/kavach-api", "apps/kavach-ui", "apps/cctns-simulator"];

// Packages whose package.json declares no SPDX licence; verified by reading their LICENSE file (record who/when).
const VERIFIED_LICENCE = {
  "png-js@1.0.0": "MIT", // LICENSE: "MIT License, Copyright (c) 2017 Devon Govett" — verified 2026-12-03 (conductor)
  // pdfjs-dist (DEP-NPM-PDFJS) → optional @napi-rs/canvas (MIT, installed) → its per-platform prebuilt binaries, which
  // npm installs only on their own OS/CPU, so license-checker cannot read them here. Each verified MIT 2026-12-03 by
  // the P14 executor: `npm view @napi-rs/canvas-<platform>@0.1.100 license` = MIT and package-lock.json "license": "MIT".
  ...Object.fromEntries([
    "android-arm64", "darwin-x64", "linux-arm-gnueabihf", "linux-arm64-gnu", "linux-arm64-musl", "linux-riscv64-gnu",
    "linux-x64-gnu", "linux-x64-musl", "win32-arm64-msvc", "win32-x64-msvc",
  ].map((p) => [`@napi-rs/canvas-${p}@0.1.100`, "MIT"])),
};

function licenceOk(name, licence) {
  if (!licence || /UNKNOWN|UNLICENSED|Custom/i.test(licence) || licence.trim().endsWith("*")) return false;
  const expr = licence.trim().replace(/^\((.*)\)$/, "$1");
  if (/\sOR\s/.test(expr)) return expr.split(/\s+OR\s+/).some((l) => licenceOk(name, l));
  if (/\sAND\s/.test(expr)) return expr.split(/\s+AND\s+/).every((l) => licenceOk(name, l));
  if (ALLOW_LINKED.includes(expr)) return true;
  if (FONT_ONLY[expr]) return FONT_ONLY[expr](name);
  return false;
}

/** Production closure of `workspaces` from package-lock.json → Set of "name@version". */
function productionClosure(workspaces) {
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8")).packages;
  const out = new Set();
  const seen = new Set();
  // Node resolution over lock keys: <from>/node_modules/<name>, then each enclosing node_modules level, then root.
  const resolveDep = (from, name) => {
    let base = from;
    for (;;) {
      const key = (base ? `${base}/` : "") + `node_modules/${name}`;
      if (lock[key]) return key;
      if (!base) return null;
      const i = base.lastIndexOf("/node_modules/");
      base = i >= 0 ? base.slice(0, i) : "";
    }
  };
  const visit = (key) => {
    if (seen.has(key)) return;
    seen.add(key);
    const entry = lock[key];
    if (!entry) return;
    if (entry.link) return visit(entry.resolved);
    if (key.includes("node_modules/")) {
      // npm aliases ("x-cjs": "npm:x@…") are reported by license-checker under the real name (entry.name)
      if (entry.private !== true) out.add(`${entry.name ?? key.split("node_modules/").pop()}@${entry.version}`);
    }
    const deps = { ...(entry.dependencies || {}), ...(entry.peerDependencies || {}), ...(entry.optionalDependencies || {}) };
    for (const name of Object.keys(deps)) {
      const k = resolveDep(key, name);
      if (k) visit(k);
      else if (!(entry.optionalDependencies && name in entry.optionalDependencies) && !(entry.peerDependenciesMeta?.[name]?.optional)) {
        throw new Error(`cannot resolve ${name} from ${key || "<root>"} in package-lock.json`);
      }
    }
  };
  for (const ws of workspaces) visit(ws);
  return out;
}

function licenceTable() {
  const checker = require("license-checker");
  return new Promise((resolve, reject) =>
    checker.init({ start: ROOT, json: true }, (err, pkgs) => (err ? reject(err) : resolve(pkgs))),
  );
}

const requested = process.argv.slice(2);
const workspaces = (requested.length ? requested : DEFAULT_WORKSPACES).filter((w) => {
  const present = existsSync(path.join(ROOT, w, "package.json"));
  if (!present) console.log(`skip (absent): ${w}`);
  return present;
});
if (workspaces.length === 0) {
  console.error("check:licences: none of the workspaces exist");
  process.exit(1);
}

let failed = 0;
const closure = productionClosure(workspaces);
const table = await licenceTable();
for (const id of [...closure].sort()) {
  const info = table[id];
  const declared = info ? (Array.isArray(info.licenses) ? info.licenses.join(" OR ") : info.licenses) : undefined;
  const lic = VERIFIED_LICENCE[id] ?? declared;
  const name = id.slice(0, id.lastIndexOf("@"));
  if (!licenceOk(name, lic)) {
    console.error(`  NOT ALLOWED  ${id}  licence=${lic ?? "<not installed / unknown>"}`);
    failed++;
  }
}
console.log(`npm: ${workspaces.join(", ")} -> ${closure.size} production package(s) checked, ${failed} violation(s)`);

if (existsSync(path.join(ROOT, "services/analytics"))) {
  // Use the analytics virtualenv when present (P15 builds it at .venv-analytics); otherwise pip-licenses on PATH.
  const venvBin = path.join(ROOT, ".venv-analytics", "bin", "pip-licenses");
  const pipLicenses = existsSync(venvBin) ? venvBin : "pip-licenses";
  const r = spawnSync(pipLicenses, ["--from=mixed", "--partial-match", `--allow-only=${PIP_ALLOW}`], {
    cwd: path.join(ROOT, "services/analytics"),
    stdio: "inherit",
  });
  if (r.error || r.status !== 0) {
    console.error(`pip-licenses: FAILED (services/analytics)${r.error ? ` — ${r.error.message}; build .venv-analytics (see services/analytics/README)` : ""}`);
    failed++;
  }
} else {
  console.log("pip: services/analytics absent, skipped");
}

if (failed) {
  console.error(`TG-LICENCE FAILED (${failed})`);
  process.exit(1);
}
console.log("TG-LICENCE ok");
