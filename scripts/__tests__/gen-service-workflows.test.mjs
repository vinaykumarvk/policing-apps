// Tests for scripts/gen-service-workflows.mjs (ADR-006 D-P7-8; p7-contract.md section 8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEPLOYABLES, ROOT, WORKFLOWS_DIR, buildArgs, dockerfilePaths, dockerfileSources, drift, edgeOrigin, generate, importedPackages,
  serviceSpec, smokePaths, workflowFile, write,
} from "../gen-service-workflows.mjs";

const YAML = createRequire(join(ROOT, "package.json"))("yaml");
const SCRIPT = join(ROOT, "scripts", "gen-service-workflows.mjs");
const on = (y) => y.on ?? y.true;

/** A minimal fake repository: packages a -> b -> c (transitive), app x imports a; app y imports nothing. */
function fakeRepo() {
  const r = mkdtempSync(join(tmpdir(), "gen-wf-"));
  const pj = (dir, obj) => { mkdirSync(join(r, dir), { recursive: true }); writeFileSync(join(r, dir, "package.json"), JSON.stringify(obj)); };
  pj("packages/a", { name: "@puda/a", dependencies: { "@policing-platform/b": "*" }, scripts: { build: "tsc" } });
  pj("packages/b", { name: "@policing-platform/b", devDependencies: { "@puda/c": "*" }, scripts: { build: "tsc" } });
  pj("packages/c", { name: "@puda/c" });
  pj("packages/d", { name: "@puda/d", scripts: { build: "tsc" } });
  pj("apps/x", { name: "@puda/x", dependencies: { "@puda/a": "*", fastify: "*" } });
  pj("apps/y", { name: "@puda/y" });
  mkdirSync(join(r, "deploy/edge"), { recursive: true });
  writeFileSync(join(r, "Dockerfile.x"), [
    "FROM node:22-alpine AS build",
    "COPY package.json package-lock.json ./",
    "COPY packages/d/src/one.ts \\",
    "     packages/d/src/one.ts",
    "COPY apps/x/ apps/x/",
    "COPY deploy/edge deploy/edge",
    "COPY --chown=1000:1000 nginx.conf /etc/nginx/nginx.conf",
    "FROM nginx AS run",
    "COPY --from=build /app/dist /usr/share/nginx/html",
    "",
  ].join("\n"));
  return r;
}

test("importedPackages follows workspace dependencies transitively, by package name", () => {
  const r = fakeRepo();
  try {
    assert.deepEqual(importedPackages("apps/x/package.json", r), ["packages/a", "packages/b", "packages/c"]);
    assert.deepEqual(importedPackages("apps/y/package.json", r), []);
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("dockerfileSources reads COPY/ADD sources, joins continuations and skips --from copies", () => {
  const r = fakeRepo();
  try {
    assert.deepEqual(dockerfileSources("Dockerfile.x", r), ["package.json", "package-lock.json", "packages/d/src/one.ts", "apps/x/", "deploy/edge", "nginx.conf"]);
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("every caller's paths cover its source, Dockerfile, manifests, workflow and every transitively imported workspace package", () => {
  for (const svc of DEPLOYABLES) {
    const spec = serviceSpec(svc);
    const src = svc === "kavach-analytics" ? "services/analytics/**" : `apps/${svc}/**`;
    for (const p of [src, spec.dockerfile, `deploy/manifests/base/${svc}/**`, `deploy/manifests/overlays/cloudrun/${svc}/**`, `${WORKFLOWS_DIR}/${workflowFile(svc)}`,
      `${WORKFLOWS_DIR}/_service-ci.yml`, `${WORKFLOWS_DIR}/_service-cd.yml`])
      assert.ok(spec.paths.includes(p), `${svc}: ${p}`);
    if (svc !== "kavach-analytics")
      for (const d of importedPackages(`apps/${svc}/package.json`)) assert.ok(spec.paths.includes(`${d}/**`), `${svc}: imported ${d}`);
    for (const p of dockerfilePaths(svc)) assert.ok(spec.paths.includes(p), `${svc}: Dockerfile source ${p}`);
  }
});

test("dopams-api: imported packages and the Dockerfile-only package authz are path-filtered and built in order", () => {
  const spec = serviceSpec("dopams-api");
  for (const d of ["shared", "workflow-engine", "api-core", "ai-signoff", "api-integrations", "authz"]) assert.ok(spec.paths.includes(`packages/${d}/**`), d);
  assert.deepEqual(spec.packages, ["packages/shared", "packages/workflow-engine", "packages/authz", "packages/api-core", "packages/ai-signoff", "packages/api-integrations"]);
  assert.deepEqual(spec.database, { name: "dopams", urlVar: "DOPAMS_DATABASE_URL", seed: true });
  assert.equal(spec.kafka, true);
  assert.deepEqual(spec.smokePaths, ["/health", "/ready"]);
});

test("UIs bake the edge origin at build time, never a run.app URL", () => {
  const edge = edgeOrigin();
  assert.match(edge, /^https:\/\//);
  assert.doesNotMatch(edge, /run\.app/);
  assert.deepEqual(buildArgs("dopams-ui"), { VITE_API_BASE_URL: `${edge}/api/dopams` });
  assert.deepEqual(buildArgs("platform-web"), { VITE_PLATFORM_API_BASE_URL: edge });
  assert.deepEqual(buildArgs("dopams-api"), {});
  for (const text of generate().values()) assert.doesNotMatch(text, /run\.app/);
  assert.deepEqual(smokePaths("dopams-ui"), ["/dopams/"]);
});

test("generated callers: pull_request and push to main with paths; CI always, CD after CI on push to main only", () => {
  const out = generate();
  assert.equal(out.size, DEPLOYABLES.length);
  for (const svc of DEPLOYABLES) {
    const y = YAML.parse(out.get(`${WORKFLOWS_DIR}/${workflowFile(svc)}`));
    const o = on(y);
    assert.deepEqual(o.pull_request.paths, o.push.paths);
    assert.deepEqual(o.push.branches, ["main"]);
    assert.equal(y.jobs.ci.uses, "./.github/workflows/_service-ci.yml");
    assert.equal(y.jobs.ci.with.service, svc);
    assert.equal(y.jobs.cd.uses, "./.github/workflows/_service-cd.yml");
    assert.equal(y.jobs.cd.needs, "ci");
    assert.equal(y.jobs.cd.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
    assert.equal(y.jobs.cd.permissions["id-token"], "write");
    assert.deepEqual(Object.keys(y.jobs.cd.secrets), ["GCP_WORKLOAD_IDENTITY_PROVIDER", "GCP_SERVICE_ACCOUNT"]);
  }
});

test("the committed caller workflows equal the generator output (--check exits 0)", () => {
  assert.deepEqual(drift(), []);
  const r = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("--check reports a hand edit, a missing caller and a stale caller", () => {
  const r = mkdtempSync(join(tmpdir(), "gen-wf-repo-"));
  try {
    // only what the generator reads: package.json files, the manifests, the Dockerfiles and the workflows directory
    for (const top of ["apps", "packages"]) for (const d of readdirSync(join(ROOT, top))) {
      const pj = join(top, d, "package.json");
      if (existsSync(join(ROOT, pj))) cpSync(join(ROOT, pj), join(r, pj));
    }
    for (const p of ["deploy/manifests", WORKFLOWS_DIR]) cpSync(join(ROOT, p), join(r, p), { recursive: true });
    for (const f of DEPLOYABLES.map((s) => serviceSpec(s).dockerfile)) cpSync(join(ROOT, f), join(r, f));
    write(r);
    assert.deepEqual(drift(r), []);
    const f = join(r, WORKFLOWS_DIR, workflowFile("dopams-api"));
    writeFileSync(f, `${readFileSync(f, "utf8")}# hand edit\n`);
    rmSync(join(r, WORKFLOWS_DIR, workflowFile("kavach-ui")));
    writeFileSync(join(r, WORKFLOWS_DIR, "svc-retired.yml"), "name: x\n");
    assert.deepEqual(drift(r).sort(), [
      `differs ${WORKFLOWS_DIR}/svc-dopams-api.yml`, `missing ${WORKFLOWS_DIR}/svc-kavach-ui.yml`, `stale ${WORKFLOWS_DIR}/svc-retired.yml`,
    ]);
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("the CLI rejects unknown arguments", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--bogus"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});
