// ADR-006 Phase 0 / P0-01 inventory generator tests (docs/spec/adr006-p0/phased-plan.yaml P0-01 generated_tests).
// Run: node --test scripts/__tests__/adr006-inventory.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { buildInventory, render, CONTEXT_MAP, INVENTORY_PATH } from "../adr006-inventory.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts/adr006-inventory.mjs");
const SCHEMA = JSON.parse(readFileSync(join(REPO, "docs/spec/adr006-p0/inventory.schema.json"), "utf8"));
const run = (args = []) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const first = run();
const inv = JSON.parse(first.stdout);
const THREE = ["dopams-api", "social-media-api", "forensic-api"];
const dup = (p) => inv.duplicates.find((d) => d.path === p);

function validator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile(SCHEMA);
}

// ---------------------------------------------------------------- CLI contract + determinism
test("CLI prints 2-space-indented JSON with a trailing newline and exits 0", () => {
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.endsWith("}\n"));
  assert.equal(first.stdout, `${JSON.stringify(inv, null, 2)}\n`);
});

test("output is byte-identical across two runs and equal to the in-process render", () => {
  const second = run();
  assert.equal(second.stdout, first.stdout);
  assert.equal(render(buildInventory(REPO)), first.stdout);
});

test("--check exits 0 when the committed inventory.json equals fresh output", () => {
  assert.equal(readFileSync(join(REPO, INVENTORY_PATH), "utf8"), first.stdout, "committed inventory.json is stale");
  const r = run(["--check"]);
  assert.equal(r.status, 0, r.stderr);
});

test("no timestamps and no absolute paths in the output", () => {
  assert.doesNotMatch(first.stdout, /"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  assert.doesNotMatch(first.stdout, /\/Users\/|\/home\/|[A-Z]:\\\\/);
  assert.ok(!first.stdout.includes(REPO), "repo root leaked into output");
});

test("object keys are sorted at every level", () => {
  const walk = (v, at) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`));
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      assert.deepEqual(keys, [...keys].sort(), `unsorted keys at ${at}`);
      for (const k of keys) walk(v[k], `${at}.${k}`);
    }
  };
  walk(inv, "$");
});

// ---------------------------------------------------------------- schema
test("inventory validates against inventory.schema.json (Ajv2020 strict)", () => {
  const v = validator();
  assert.ok(v(inv), JSON.stringify(v.errors?.slice(0, 3)));
});

test("schema rejects absolute and parent-relative paths and unknown fields", () => {
  const v = validator();
  const abs = structuredClone(inv);
  abs.services[0].path = "/Users/someone/repo/apps/x";
  assert.equal(v(abs), false);
  const up = structuredClone(inv);
  up.http_calls[0].file = "../outside.ts";
  assert.equal(v(up), false);
  const extra = structuredClone(inv);
  extra.generated_at = "2026-01-01T00:00:00Z";
  assert.equal(v(extra), false);
});

// ---------------------------------------------------------------- known facts (plan P0-01 generated_tests)
test("services: platform-api and the four domain APIs by directory name; IQW and Knowledge as external repos", () => {
  const byPath = new Map(inv.services.map((s) => [s.path, s]));
  assert.equal(byPath.get("apps/platform-api")?.id, "platform-api");
  for (const a of ["dopams-api", "social-media-api", "forensic-api", "kavach-api"]) assert.equal(byPath.get(`apps/${a}`)?.id, a);
  const ext = inv.services.filter((s) => s.kind === "external");
  assert.deepEqual(ext.map((s) => s.repo).sort(), ["Generic-RAG-app", "compliant-parser"]);
  assert.ok(ext.every((s) => s.languages.includes("python") && /^docs\/adr\/006-.*\.md:\d+$/.test(s.source)));
  assert.equal(ext.find((s) => s.repo === "Generic-RAG-app").deployed_as, "police-cases-kb");
  assert.ok(byPath.get("domains/iqw-api") && byPath.get("domains/knowledge"), "in-repo domain adapters listed");
  assert.ok(!byPath.has("apps/api"), "PUDA apps/api is out of the policing estate");
});

test("http_calls: DOPAMS_API_URL found in apps/forensic-api/src/services/dopams-sync.ts", () => {
  const h = inv.http_calls.find((x) => x.env === "DOPAMS_API_URL" && x.file === "apps/forensic-api/src/services/dopams-sync.ts");
  assert.ok(h);
  assert.equal(h.kind, "service");
  assert.equal(h.target, "dopams-api");
  assert.ok(!inv.http_calls.some((x) => /DATABASE_URL$/.test(x.env)), "database URLs belong in databases");
});

test("topics: cctns.fir.v1 constant found, consumed by kavach-api", () => {
  const t = inv.topics.find((x) => x.topic === "cctns.fir.v1");
  assert.ok(t);
  assert.equal(t.file, "packages/api-integrations/src/connectors/cctns-event.ts");
  assert.ok(t.references.some((r) => r.file === "apps/kavach-api/src/events/fir-consumer.ts" && r.role.includes("consumer")));
  assert.ok(inv.topics.some((x) => x.topic === "cctns.fir.v1.dlq" && x.dlq === true));
});

// ADR-006 Phase 1 (B-P1-08-1 decision c) and Phase 3 (chassis): inventory.json is regenerated from today's tree. The
// identical per-app src/auth.ts went in P1-05; logger.ts/redact.ts (P3-01), migrate-runner.ts (P3-04) and
// ai-signoff-registry.ts (P3-05) now live in @puda/api-core and @puda/ai-signoff, so no per-app copy is left.
test("duplicates: the chassis copies (logger, redact, auth, migrate-runner, ai-signoff-registry) are gone from every API", () => {
  const SERVICES = ["dopams-api", "forensic-api", "social-media-api", "kavach-api", "platform-api"];
  for (const p of ["src/logger.ts", "src/redact.ts", "src/auth.ts", "src/migrate-runner.ts", "src/ai-signoff-registry.ts"]) {
    assert.equal(dup(p), undefined, p);
    for (const s of SERVICES) assert.ok(!existsSync(join(REPO, "apps", s, p)), `${s}/${p}`);
  }
});

test("duplicates: the domain AI sign-off modules remain per-app (table handlers only) and are recorded as diverged", () => {
  const d = dup("src/ai-signoff-handlers.ts");
  assert.ok(d);
  assert.equal(d.identical, false);
  assert.deepEqual(d.services, [...THREE].sort());
});

// Phase 1: kavach (P1-06) and the three domains (P1-05) no longer mint tokens or mount api-core login routes; only
// platform-api authenticates users.
test("auth_surfaces: only platform-api logs users in; kavach and the domains verify platform tokens and mint none", () => {
  const session = inv.auth_surfaces.find((a) => a.file === "apps/kavach-api/src/auth/session.ts" && a.kind === "auth-module");
  assert.ok(session);
  assert.match(session.detail, /verifies-platform-token/);
  for (const a of inv.auth_surfaces.filter((x) => x.service !== "platform-api")) {
    assert.doesNotMatch(a.detail, /issues-local-token/, a.file);
    assert.ok(!(a.kind === "route" && /\/auth\/(login|ldap|otp|mfa|password|refresh)\b/.test(a.detail)), `${a.service} ${a.detail}`);
  }
  assert.ok(inv.auth_surfaces.some((a) => a.service === "platform-api" && a.detail === "/api/v1/platform/auth/login"));
  for (const s of THREE) assert.ok(!inv.auth_surfaces.some((a) => a.service === s && a.detail === "@puda/api-core:createAuthRoutes"), s);
});

test("databases: each domain API has its own Postgres; kavach resolved through the bundle env generator", () => {
  const dbOf = (svc) => new Set(inv.databases.filter((d) => d.service === svc).map((d) => d.name));
  assert.ok(dbOf("dopams-api").has("dopams"));
  assert.ok(dbOf("social-media-api").has("social_media"));
  assert.ok(dbOf("forensic-api").has("forensic"));
  // Phase 2's one-URL compose also declares KAVACH_DATABASE_URL (a literal, no generator); pick the bundle's.
  const kav = inv.databases.find((d) => d.service === "kavach-api" && d.env === "KAVACH_DATABASE_URL" && d.source.startsWith("deploy/kavach-demo/"));
  assert.equal(kav?.name, "kavach");
  assert.match(kav.resolved_from, /^deploy\/kavach-demo\/gen-env\.sh:\d+$/);
  assert.ok(dbOf("platform-api").has("policing_platform"));
});

test("shared_libs: case-core and evidence-core recorded with their importers", () => {
  const libs = Object.fromEntries(inv.shared_libs.map((l) => [l.path, l]));
  for (const p of ["packages/case-core", "packages/evidence-core"]) {
    assert.ok(libs[p], p);
    assert.ok(libs[p].importers.includes("apps/platform-api"), p);
  }
  assert.ok(libs["packages/case-core"].import_sites.includes("apps/platform-api/src/services/case-projection.ts"));
});

test("Case360 fixture read and platform-web launch registry recorded", () => {
  assert.ok(inv.fixture_reads.some((r) => r.file === "apps/platform-api/src/services/case-projection.ts" && r.fixture === "fixtures/platform/cases.json"));
  assert.ok(inv.app_registry.some((a) => a.app_id === "kavach" && a.launch_url === "/domains/kavach"));
  assert.ok(inv.services.some((s) => s.path === "apps/platform-web" && s.kind === "ui"));
});

test("Kafka code lives in kavach-api and the api-integrations connectors, and only kavach-api runs it", () => {
  const rows = inv.messaging.filter((m) => m.library === "kafkajs");
  assert.deepEqual([...new Set(rows.map((m) => m.owner))].sort(), ["api-integrations", "kavach-api"]);
  const lib = rows.filter((m) => m.owner === "api-integrations");
  assert.ok(lib.length > 0 && lib.every((m) => Array.isArray(m.used_by)));
  assert.deepEqual([...new Set(lib.flatMap((m) => m.used_by))], ["kavach-api"]);
});

test("database servers include the KAVACH Postgres image built from deploy/kavach-db", () => {
  const k = inv.database_servers.find((s) => s.compose_service === "kavach-db" && s.source.startsWith("deploy/kavach-demo/docker-compose.yml:"));
  assert.ok(k);
  assert.equal(k.build, "deploy/kavach-db");
  assert.equal(k.dockerfile, "deploy/kavach-db/Dockerfile");
});

test("scope enforcement modules recorded per backend, with identical copies detectable by hash", () => {
  const filters = THREE.map((s) => inv.scope_enforcement.find((x) => x.file === `apps/${s}/src/scope-filter.ts`));
  assert.ok(filters.every(Boolean));
  assert.equal(new Set(filters.map((x) => x.sha256)).size, 1, "the three scope-filter.ts copies are identical today");
  assert.ok(inv.scope_enforcement.some((x) => x.file === "apps/kavach-api/src/query/scope-binder.ts"));
});

test("backend frameworks and core-entity owners for P0-02 (users, postings) are recorded", () => {
  const svc = Object.fromEntries(inv.services.map((s) => [s.id, s]));
  for (const s of [...THREE, "kavach-api"]) assert.ok(svc[s].frameworks.includes("fastify"), s);
  assert.ok(svc["kavach-api"].frameworks.includes("kafkajs"));
  assert.ok(svc.analytics.frameworks.includes("fastapi"));
  assert.ok(inv.core_entities.some((e) => e.entity === "posting" && e.service === "platform-api"));
  assert.ok(inv.core_entities.some((e) => e.entity === "user" && e.service === "platform-api"));
});

// ---------------------------------------------------------------- ADR Context completeness
test("every ADR-006 Context item 1-7 maps to non-empty inventory fields and has a fact check", () => {
  assert.deepEqual(inv.context_map, CONTEXT_MAP);
  assert.equal(Object.keys(inv.context_map).length, 7);
  for (const [item, fields] of Object.entries(inv.context_map)) {
    for (const f of fields) {
      const m = /^([a-z_]+)(?:\[kind=([a-z-]+)\])?$/.exec(f);
      assert.ok(m, `${item}: bad field ref ${f}`);
      const arr = inv[m[1]];
      assert.ok(Array.isArray(arr), `${item}: ${m[1]} missing`);
      const rows = m[2] ? arr.filter((x) => x.kind === m[2]) : arr;
      assert.ok(rows.length > 0, `${item}: ${f} is empty`);
    }
  }
  assert.deepEqual(inv.adr_fact_checks.map((c) => c.item), [1, 2, 3, 4, 5, 6, 7]);
  for (const c of inv.adr_fact_checks) assert.ok(c.evidence.length > 0, `item ${c.item} has no evidence`);
  for (const i of [2, 3, 6]) assert.equal(inv.adr_fact_checks[i - 1].holds, true, `ADR Context item ${i}`);
  // Items 1 (per-app sessions / auth.ts) and 5 (identical auth.ts) described the pre-SSO state that ADR-006 Phase 1
  // removed; the generator now reports them as no longer holding.
  for (const i of [1, 5]) assert.equal(inv.adr_fact_checks[i - 1].holds, false, `ADR Context item ${i} resolved by Phase 1`);
  // Item 5's per-app plumbing copies were removed by Phase 3; the evidence says so for every path.
  assert.ok(inv.adr_fact_checks[4].evidence.every((e) => / no per-app copies$/.test(e)), inv.adr_fact_checks[4].evidence.join("; "));
});
