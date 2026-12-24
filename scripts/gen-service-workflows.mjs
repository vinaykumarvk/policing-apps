#!/usr/bin/env node
// ADR-006 D-P7-8 (p7-contract.md section 8): writes one caller workflow per deployable, .github/workflows/svc-<deployable>.yml.
//
//   node scripts/gen-service-workflows.mjs           write the caller workflows (and delete stale svc-*.yml files)
//   node scripts/gen-service-workflows.mjs --check   exit 0 only when the committed files equal the generator output
//
// Each caller runs .github/workflows/_service-ci.yml on pull requests and on pushes to main, and on a push to main also
// .github/workflows/_service-cd.yml after CI. The two reusable workflows are hand-written; this script owns only the callers.
//
// Path filters of a caller cover everything that changes the deployable's tests or image:
//   - its source directory (apps/<deployable>/**; services/analytics/** for kavach-analytics) and its Dockerfile;
//   - every workspace package it imports, transitively, from package.json (@puda/* and @policing-platform/* by
//     package name), plus every package and root file its Dockerfile copies (e.g. packages/authz, nginx confs);
//   - deploy/manifests/base/<deployable>/** and deploy/manifests/overlays/cloudrun/<deployable>/**, the renderer;
//   - the caller itself and the two reusable workflows.
// UIs that bake an API URL at build time get the edge origin (PLATFORM_EDGE_ORIGIN of the cloudrun overlay), never a
// run.app URL.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKFLOWS_DIR = ".github/workflows";
export const GENERATOR = "scripts/gen-service-workflows.mjs";

export const NODE_APIS = ["platform-api", "dopams-api", "forensic-api", "social-media-api", "kavach-api", "case-fir-api", "entity-registry-api", "read-side-api", "raise112-api"];
export const UIS = ["platform-web", "dopams-ui", "forensic-ui", "social-media-ui", "kavach-ui", "raise112-ui"];
export const DEPLOYABLES = [...NODE_APIS, "kavach-analytics", ...UIS, "cctns-simulator", "raise112-simulator"];

// Domain API suites run against a fresh database (deploy/kavach-db build) and Kafka, as the P5-P7 oracles run them
// (checks/_lib.sh api_green): migrate, then seed where the app has seed data. platform-api runs without a database and
// kavach-api provisions its own (src/test-global-setup.ts).
export const API_DB = {
  "dopams-api": { name: "dopams", urlVar: "DOPAMS_DATABASE_URL", seed: true },
  "forensic-api": { name: "forensic", urlVar: "FORENSIC_DATABASE_URL", seed: true },
  "social-media-api": { name: "social_media", urlVar: "SM_DATABASE_URL", seed: true },
  "case-fir-api": { name: "case_fir", urlVar: "CCTNS_DATABASE_URL", seed: false },
  "entity-registry-api": { name: "entity_registry", urlVar: "ENTITY_DATABASE_URL", seed: false },
  "read-side-api": { name: "read_side", urlVar: "READSIDE_DATABASE_URL", seed: false },
  "raise112-api": { name: "raise112", urlVar: "RAISE112_DATABASE_URL", seed: false },
};

// UI mounts behind the edge (docs/spec/adr006-p2/edge-routes.json) and the API URL each bakes in at build time.
// kavach-ui declares no API build argument (its code default is relative to the edge).
export const UI_BUILD = {
  "platform-web": { mount: "/", args: (edge) => ({ VITE_PLATFORM_API_BASE_URL: edge }) },
  "dopams-ui": { mount: "/dopams/", args: (edge) => ({ VITE_API_BASE_URL: `${edge}/api/dopams` }) },
  "forensic-ui": { mount: "/forensic/", args: (edge) => ({ VITE_API_BASE_URL: `${edge}/api/forensic` }) },
  "social-media-ui": { mount: "/social/", args: (edge) => ({ VITE_API_BASE_URL: `${edge}/api/social-media` }) },
  "kavach-ui": { mount: "/kavach/", args: () => ({}) },
  "raise112-ui": { mount: "/raise112/", args: () => ({}) },
};

// Build order of the workspace packages (the order of the root build:packages script); others follow alphabetically.
export const PACKAGE_ORDER = ["packages/shared", "packages/workflow-engine", "packages/authz", "packages/api-core", "packages/ai-signoff", "packages/api-integrations"];

const readJson = (root, p) => JSON.parse(readFileSync(join(root, p), "utf8"));

export const sourceDir = (svc) => (svc === "kavach-analytics" ? "services/analytics" : `apps/${svc}`);
export const dockerfileOf = (svc) => (svc === "kavach-analytics" ? "Dockerfile.analytics" : `Dockerfile.${svc}`);
export const workspaceOf = (svc) => (svc === "kavach-analytics" ? "" : `apps/${svc}`);
export const workflowFile = (svc) => `svc-${svc}.yml`;

/** Map of workspace package name → directory (packages/<dir>) for every package with a package.json. */
export function workspacePackages(root = ROOT) {
  const out = new Map();
  const dir = join(root, "packages");
  if (!existsSync(dir)) return out;
  for (const d of readdirSync(dir).sort()) {
    const pj = join("packages", d, "package.json");
    if (existsSync(join(root, pj))) out.set(readJson(root, pj).name, `packages/${d}`);
  }
  return out;
}

const workspaceDeps = (pkg, byName) =>
  Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.peerDependencies ?? {}) }).filter((n) => byName.has(n)).map((n) => byName.get(n));

/** The workspace package directories a package.json imports, transitively (sorted). */
export function importedPackages(pkgJsonPath, root = ROOT) {
  const byName = workspacePackages(root);
  const seen = new Set();
  const queue = workspaceDeps(readJson(root, pkgJsonPath), byName);
  while (queue.length) {
    const dir = queue.shift();
    if (seen.has(dir)) continue;
    seen.add(dir);
    queue.push(...workspaceDeps(readJson(root, `${dir}/package.json`), byName));
  }
  return [...seen].sort();
}

/** Build-context sources a Dockerfile copies (COPY/ADD without --from), continuation lines joined. */
export function dockerfileSources(dockerfile, root = ROOT) {
  const text = readFileSync(join(root, dockerfile), "utf8").replace(/\\\r?\n/g, " ");
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(COPY|ADD)\s+(.*)$/i.exec(line);
    if (!m) continue;
    let args = m[2].trim();
    if (args.startsWith("[")) args = JSON.parse(args).join(" ");
    const words = args.split(/\s+/).filter(Boolean);
    if (words.some((w) => /^--from(=|$)/.test(w))) continue;
    const srcs = words.filter((w) => !w.startsWith("--")).slice(0, -1);
    for (const s of srcs) out.push(s.replace(/^\.\//, ""));
  }
  return out;
}

/** Path filter globs for the Dockerfile sources: a whole package for packages/<p>/..., the dir or file otherwise. */
export function dockerfilePaths(svc, root = ROOT) {
  const own = `${sourceDir(svc)}/`;
  const out = new Set();
  for (const s of dockerfileSources(dockerfileOf(svc), root)) {
    if (s === "." || s === "" || s.startsWith(own)) continue;
    const pkg = /^(packages\/[^/]+)\//.exec(s);
    if (pkg) out.add(`${pkg[1]}/**`);
    else if (s.endsWith("/")) out.add(`${s}**`);
    else if (isDir(join(root, s))) out.add(`${s}/**`);
    else out.add(s);
  }
  return [...out];
}

function isDir(p) {
  try { readdirSync(p); return true; } catch { return false; }
}

/** The edge origin UIs bake in: PLATFORM_EDGE_ORIGIN of the dopams-ui cloudrun overlay. */
export function edgeOrigin(root = ROOT) {
  const f = "deploy/manifests/overlays/cloudrun/dopams-ui/container-patch.yaml";
  const m = /name:\s*PLATFORM_EDGE_ORIGIN\s*\n\s*value:\s*["']?(https:\/\/[^\s"']+)/.exec(readFileSync(join(root, f), "utf8"));
  if (!m) throw new Error(`${f}: no PLATFORM_EDGE_ORIGIN value`);
  const origin = m[1].replace(/\/+$/, "");
  if (/\.run\.app$/i.test(new URL(origin).hostname)) throw new Error(`${f}: PLATFORM_EDGE_ORIGIN must be the edge, not a run.app URL (${origin})`);
  return origin;
}

/** Docker build arguments of a deployable (only UIs have any); each must be declared by an ARG in its Dockerfile. */
export function buildArgs(svc, root = ROOT) {
  const ui = UI_BUILD[svc];
  if (!ui) return {};
  const args = ui.args(edgeOrigin(root));
  const df = readFileSync(join(root, dockerfileOf(svc)), "utf8");
  for (const k of Object.keys(args)) if (!new RegExp(`^ARG ${k}(=|\\s|$)`, "m").test(df)) throw new Error(`${dockerfileOf(svc)} declares no ARG ${k}`);
  return args;
}

/** Smoke paths probed on the tag URL: the base manifest's probe paths (/health, /ready) for services, the mount for UIs. */
export function smokePaths(svc, root = ROOT) {
  if (UI_BUILD[svc]) return [UI_BUILD[svc].mount];
  const base = join(root, "deploy/manifests/base", svc, "service.yaml");
  const found = existsSync(base) ? [...readFileSync(base, "utf8").matchAll(/^\s*path:\s*(\/\S*)\s*$/gm)].map((m) => m[1]) : [];
  const paths = [...new Set(["/health", ...found])];
  if (svc === "cctns-simulator" && !paths.includes("/ready")) paths.push("/ready");
  return paths;
}

const sortPackages = (dirs) =>
  [...dirs].sort((a, b) => {
    const ia = PACKAGE_ORDER.indexOf(a), ib = PACKAGE_ORDER.indexOf(b);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 1e6 : ia) - (ib < 0 ? 1e6 : ib);
    return a.localeCompare(b);
  });

/** Everything the caller needs for one deployable. */
export function serviceSpec(svc, root = ROOT) {
  if (!DEPLOYABLES.includes(svc)) throw new Error(`unknown deployable ${svc}`);
  const ws = workspaceOf(svc);
  const imported = ws ? importedPackages(`${ws}/package.json`, root) : [];
  const dockerPaths = dockerfilePaths(svc, root);
  const dockerPkgs = dockerPaths.filter((p) => /^packages\/[^/]+\/\*\*$/.test(p)).map((p) => p.slice(0, -3));
  // Packages to build before typecheck/tests: the imported ones (and theirs), plus those the Dockerfile builds.
  const buildable = sortPackages(new Set([...imported, ...(ws ? dockerPkgs : [])]))
    .filter((d) => existsSync(join(root, d, "package.json")) && readJson(root, `${d}/package.json`).scripts?.build);
  const paths = new Set([
    `${sourceDir(svc)}/**`,
    dockerfileOf(svc),
    ...imported.map((d) => `${d}/**`),
    ...dockerPaths,
    `deploy/manifests/base/${svc}/**`,
    `deploy/manifests/overlays/cloudrun/${svc}/**`,
    "scripts/render-manifests.mjs",
    `${WORKFLOWS_DIR}/_service-ci.yml`,
    `${WORKFLOWS_DIR}/_service-cd.yml`,
    `${WORKFLOWS_DIR}/${workflowFile(svc)}`,
  ]);
  if (ws) for (const f of ["package.json", "package-lock.json"]) paths.add(f);
  return {
    service: svc,
    dockerfile: dockerfileOf(svc),
    workspace: ws,
    packages: buildable,
    database: API_DB[svc] ?? null,
    kafka: Boolean(API_DB[svc]),
    buildArgs: buildArgs(svc, root),
    smokePaths: smokePaths(svc, root),
    ui: Boolean(UI_BUILD[svc]),
    paths: [...paths],
  };
}

const q = (s) => JSON.stringify(String(s)); // a JSON string is a valid double-quoted YAML scalar
const list = (items, indent) => items.map((i) => `${" ".repeat(indent)}- ${q(i)}`).join("\n");
const buildArgLines = (args) => Object.entries(args).map(([k, v]) => `${k}=${v}`).join("\n");
const block = (text, indent) => (text ? `|\n${text.split("\n").map((l) => `${" ".repeat(indent)}${l}`).join("\n")}` : '""');

/** The text of .github/workflows/svc-<deployable>.yml. */
export function renderWorkflow(spec) {
  const db = spec.database;
  const args = buildArgLines(spec.buildArgs);
  return `# GENERATED by ${GENERATOR} (ADR-006 D-P7-8; p7-contract.md section 8). Do not edit by hand:
# change the generator and run \`node ${GENERATOR}\`; CI fails when this file differs from its output (--check).
name: svc ${spec.service}

on:
  pull_request:
    paths:
${list(spec.paths, 6)}
  push:
    branches: [main]
    paths:
${list(spec.paths, 6)}

permissions:
  contents: read

concurrency:
  group: svc-${spec.service}-\${{ github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  ci:
    uses: ./.github/workflows/_service-ci.yml
    with:
      service: ${spec.service}
      dockerfile: ${spec.dockerfile}
      workspace: ${q(spec.workspace)}
      packages: ${q(spec.packages.join(" "))}
      database: ${q(db?.name ?? "")}
      database_url_var: ${q(db?.urlVar ?? "")}
      seed: ${Boolean(db?.seed)}
      kafka: ${spec.kafka}
      build_args: ${block(args, 8)}

  cd:
    needs: ci
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    uses: ./.github/workflows/_service-cd.yml
    permissions:
      contents: read
      id-token: write
    with:
      service: ${spec.service}
      dockerfile: ${spec.dockerfile}
      build_args: ${block(args, 8)}
      smoke_paths: ${q(spec.smokePaths.join(" "))}
      ui: ${spec.ui}
    secrets:
      GCP_WORKLOAD_IDENTITY_PROVIDER: \${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}
      GCP_SERVICE_ACCOUNT: \${{ secrets.GCP_SERVICE_ACCOUNT }}
`;
}

/** Map of repo-relative path → file text for every caller workflow. */
export function generate(root = ROOT) {
  const out = new Map();
  for (const svc of DEPLOYABLES) out.set(`${WORKFLOWS_DIR}/${workflowFile(svc)}`, renderWorkflow(serviceSpec(svc, root)));
  return out;
}

/** Differences between the generator output and the files on disk: missing, differing and stale svc-*.yml files. */
export function drift(root = ROOT) {
  const want = generate(root);
  const problems = [];
  for (const [p, text] of want) {
    const abs = join(root, p);
    if (!existsSync(abs)) problems.push(`missing ${p}`);
    else if (readFileSync(abs, "utf8") !== text) problems.push(`differs ${p}`);
  }
  const dir = join(root, WORKFLOWS_DIR);
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (/^svc-.*\.ya?ml$/.test(f) && !want.has(`${WORKFLOWS_DIR}/${f}`)) problems.push(`stale ${WORKFLOWS_DIR}/${f}`);
  return problems;
}

export function write(root = ROOT) {
  const want = generate(root);
  for (const [p, text] of want) writeFileSync(join(root, p), text);
  const dir = join(root, WORKFLOWS_DIR);
  for (const f of readdirSync(dir)) if (/^svc-.*\.ya?ml$/.test(f) && !want.has(`${WORKFLOWS_DIR}/${f}`)) rmSync(join(dir, f));
  return [...want.keys()];
}

function main(argv) {
  if (argv.length > 1 || (argv[0] && argv[0] !== "--check")) {
    process.stderr.write("usage: node scripts/gen-service-workflows.mjs [--check]\n");
    process.exit(2);
  }
  if (argv[0] === "--check") {
    const problems = drift();
    if (problems.length) {
      process.stderr.write(`gen-service-workflows: committed workflows differ from the generator output:\n  ${problems.join("\n  ")}\nrun: node ${GENERATOR}\n`);
      process.exit(1);
    }
    process.stdout.write(`gen-service-workflows: ${DEPLOYABLES.length} caller workflows up to date\n`);
    return;
  }
  for (const p of write()) process.stdout.write(`wrote ${p}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
