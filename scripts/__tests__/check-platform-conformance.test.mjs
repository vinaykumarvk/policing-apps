// ADR-006 Phase 0 / P0-04 conformance checker tests (docs/spec/adr006-p0/phased-plan.yaml P0-04 generated_tests).
// Run: node --test scripts/__tests__/check-platform-conformance.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { BASELINE_PATH, CAT, CONFORMANCE_PATH, SCHEMA_PATH, buildBaseline, render } from "../check-platform-conformance.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts/check-platform-conformance.mjs");
const CF_IDS = ["CF-TOKEN", "CF-NO-LOCAL-LOGIN", "CF-SCOPE", "CF-HEALTH", "CF-TRACE", "CF-EVENT-ENVELOPE", "CF-AUDIT", "CF-NO-CROSS-DB"];
const readJson = (p) => JSON.parse(readFileSync(join(REPO, p), "utf8"));
const run = (args = [], cwd = REPO) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const conf = readJson(CONFORMANCE_PATH);
const services = readJson(`${CAT}/services.json`);
const first = run(["--baseline"]);
const base = JSON.parse(first.stdout);
const row = (b, id) => b.services.find((r) => r.service_id === id);

// ---------------------------------------------------------------- contract
test("conformance.json validates (Ajv2020 strict) and lists the 8 CF ids once each", () => {
  const v = new Ajv2020({ strict: true, allErrors: true }).compile(readJson(SCHEMA_PATH));
  assert.ok(v(conf), JSON.stringify(v.errors));
  const ids = conf.requirements.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of CF_IDS) assert.ok(ids.includes(id), id);
  for (const r of conf.requirements) assert.ok(r.hard_gate_phase >= 1 && r.hard_gate_phase <= 7, r.id);
});

test("hard gates follow the ADR migration table (identity in phase 1)", () => {
  const gate = Object.fromEntries(conf.requirements.map((r) => [r.id, r.hard_gate_phase]));
  assert.equal(gate["CF-TOKEN"], 1);
  assert.equal(gate["CF-NO-LOCAL-LOGIN"], 1);
  assert.equal(gate["CF-HEALTH"], 3);
  assert.equal(gate["CF-TRACE"], 7);
});

// ---------------------------------------------------------------- CLI contract + determinism
test("--baseline prints sorted 2-space JSON with a trailing newline, byte-identical across runs and to the committed file", () => {
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.endsWith("}\n"));
  assert.equal(run(["--baseline"]).stdout, first.stdout);
  assert.equal(render(buildBaseline(REPO)), first.stdout);
  assert.equal(readFileSync(join(REPO, BASELINE_PATH), "utf8"), first.stdout);
  assert.equal(run(["--baseline", "--check"]).status, 0);
});

test("baseline has no absolute paths or timestamps", () => {
  assert.ok(!/\/Users\/|\/home\/|[A-Z]:\\\\/.test(first.stdout));
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(first.stdout));
});

test("default REPORT mode exits 0 despite known gaps", () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /REPORT mode/);
  assert.match(r.stdout, /FAIL kavach CF-NO-LOCAL-LOGIN/);
});

// ---------------------------------------------------------------- baseline facts
test("every baseline row is a catalogue service with a valid result for every CF id", () => {
  const sids = new Set(services.services.map((s) => s.id));
  for (const r of base.services) {
    assert.ok(sids.has(r.service_id), r.service_id);
    assert.deepEqual(Object.keys(r.results).sort(), [...CF_IDS].sort());
    for (const v of Object.values(r.results)) assert.ok(["pass", "fail", "n/a", "unknown"].includes(v));
  }
});

test("baseline covers every in-repo backend service in services.json", () => {
  const backend = /^apps\/[^/]+-api$|^apps\/platform-api$/;
  const refs = (s) => [].concat(s.origin?.ref ?? [], s.origin?.refs ?? []);
  for (const s of services.services.filter((x) => x.origin?.kind === "repo-path" && refs(x).some((r) => backend.test(r))))
    assert.ok(row(base, s.id), s.id);
});

test("known facts: kavach fails CF-NO-LOCAL-LOGIN (own HS256 sessions); identity-postings passes CF-TOKEN as issuer", () => {
  const k = row(base, "kavach");
  assert.equal(k.results["CF-NO-LOCAL-LOGIN"], "fail");
  assert.ok(k.details["CF-NO-LOCAL-LOGIN"].evidence.some((e) => e.startsWith("apps/kavach-api/src/auth/session.ts:")));
  const ip = row(base, "identity-postings");
  assert.equal(ip.results["CF-TOKEN"], "pass");
  assert.equal(ip.results["CF-NO-LOCAL-LOGIN"], "n/a");
  assert.ok(ip.details["CF-TOKEN"].evidence.some((e) => e.startsWith("packages/authz/src/delegation.ts:")));
});

test("Python external services are listed with contract obligations only (unknown, no evidence)", () => {
  for (const id of ["iqw", "knowledge"]) {
    const r = row(base, id);
    assert.equal(r.kind, "external");
    for (const cf of CF_IDS) assert.equal(r.results[cf], "unknown");
  }
});

test("no pass without evidence", () => {
  for (const r of base.services)
    for (const cf of CF_IDS) if (r.results[cf] === "pass") assert.ok(r.details[cf].evidence.length > 0, `${r.service_id} ${cf}`);
});

// ---------------------------------------------------------------- fixture trees: detection is real, not hard-coded
const VERIFIER = `import { verifyDelegationForExchange } from "@policing-platform/authz";\nexport const v = verifyDelegationForExchange;\n`;
const SESSION = `import { SignJWT } from "jose";\nexport const mint = (c) => new SignJWT(c).setProtectedHeader({ alg: "HS256" });\n`;
const ISSUER = [
  `import { mintLaunchToken, verifyPlatformToken } from "../../../../packages/authz/src";`,
  `import { buildJwks } from "../../../../packages/authz/src";`,
  `export const x = [mintLaunchToken, verifyPlatformToken, buildJwks];`,
].join("\n");

function fixtureTree(files, { pinnedVerifier = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cf-fixture-"));
  for (const f of [CONFORMANCE_PATH, SCHEMA_PATH, `${CAT}/services.json`, `${CAT}/events.json`, "packages/api-core/src/app-builder.ts"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    copyFileSync(join(REPO, f), join(root, f));
  }
  const dlg = "packages/authz/src/delegation.ts";
  mkdirSync(dirname(join(root, dlg)), { recursive: true });
  const real = readFileSync(join(REPO, dlg), "utf8");
  writeFileSync(join(root, dlg), pinnedVerifier ? real : real.replaceAll(`algorithms: ["EdDSA"]`, `algorithms: ["HS256"]`));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
function baselineOf(root) {
  const r = run(["--baseline", "--root", root]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("fixture: kavach with a local SignJWT session fails CF-NO-LOCAL-LOGIN; the same tree without it passes", () => {
  const bad = fixtureTree({ "apps/kavach-api/src/auth/verify.ts": VERIFIER, "apps/kavach-api/src/auth/session.ts": SESSION });
  const good = fixtureTree({ "apps/kavach-api/src/auth/verify.ts": VERIFIER });
  try {
    const b = row(baselineOf(bad), "kavach");
    assert.equal(b.results["CF-NO-LOCAL-LOGIN"], "fail");
    assert.equal(b.results["CF-TOKEN"], "fail");
    assert.deepEqual(b.details["CF-NO-LOCAL-LOGIN"].evidence, ["apps/kavach-api/src/auth/session.ts:2"]);
    const g = row(baselineOf(good), "kavach");
    assert.equal(g.results["CF-NO-LOCAL-LOGIN"], "pass");
    assert.equal(g.results["CF-TOKEN"], "pass");
  } finally {
    rmSync(bad, { recursive: true, force: true });
    rmSync(good, { recursive: true, force: true });
  }
});

test("fixture: a session table migration alone fails CF-NO-LOCAL-LOGIN; tests and fixtures are not scanned", () => {
  const root = fixtureTree({
    "apps/kavach-api/src/auth/verify.ts": VERIFIER,
    "apps/kavach-api/migrations/001_auth.sql": "CREATE TABLE IF NOT EXISTS kavach.session_revocation (jti text);\n",
    "apps/kavach-api/src/__tests__/session.test.ts": SESSION,
  });
  try {
    const k = row(baselineOf(root), "kavach");
    assert.equal(k.results["CF-NO-LOCAL-LOGIN"], "fail");
    assert.deepEqual(k.details["CF-NO-LOCAL-LOGIN"].evidence, ["apps/kavach-api/migrations/001_auth.sql:1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixture: identity-postings CF-TOKEN needs signer + JWKS + pinned verifier; each missing piece flips it to fail", () => {
  const ok = fixtureTree({ "apps/platform-api/src/auth/issuer.ts": ISSUER });
  const noJwks = fixtureTree({ "apps/platform-api/src/auth/issuer.ts": ISSUER.replace(/^import \{ buildJwks \}.*$/m, "") });
  const unpinned = fixtureTree({ "apps/platform-api/src/auth/issuer.ts": ISSUER }, { pinnedVerifier: false });
  const empty = fixtureTree({ "apps/platform-api/src/index.ts": "export {};\n" });
  try {
    assert.equal(row(baselineOf(ok), "identity-postings").results["CF-TOKEN"], "pass");
    assert.equal(row(baselineOf(noJwks), "identity-postings").results["CF-TOKEN"], "fail");
    assert.equal(row(baselineOf(unpinned), "identity-postings").results["CF-TOKEN"], "fail");
    assert.equal(row(baselineOf(empty), "identity-postings").results["CF-TOKEN"], "fail");
  } finally {
    for (const d of [ok, noJwks, unpinned, empty]) rmSync(d, { recursive: true, force: true });
  }
});

test("fixture: foreign database env fails CF-NO-CROSS-DB, own-only passes, bare DATABASE_URL is unknown", () => {
  const foreign = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = [process.env.KAVACH_DATABASE_URL, process.env.CCTNS_QUERY_DATABASE_URL];\n" });
  const own = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = process.env.KAVACH_DATABASE_URL;\n" });
  const bare = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = process.env.DATABASE_URL;\n" });
  try {
    assert.equal(row(baselineOf(foreign), "kavach").results["CF-NO-CROSS-DB"], "fail");
    assert.equal(row(baselineOf(own), "kavach").results["CF-NO-CROSS-DB"], "pass");
    assert.equal(row(baselineOf(bare), "kavach").results["CF-NO-CROSS-DB"], "unknown");
  } finally {
    for (const d of [foreign, own, bare]) rmSync(d, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- own input errors -> non-zero
test("input errors exit 2: invalid conformance.json, bad regex, unknown argument", () => {
  const broken = fixtureTree({});
  const badRegex = fixtureTree({});
  try {
    writeFileSync(join(broken, CONFORMANCE_PATH), "{ not json");
    assert.equal(run(["--root", broken]).status, 2);
    const c = JSON.parse(readFileSync(join(badRegex, CONFORMANCE_PATH), "utf8"));
    c.named_conditions["correlation-id"].source_matches.pattern = "([unclosed";
    writeFileSync(join(badRegex, CONFORMANCE_PATH), JSON.stringify(c));
    const r = run(["--root", badRegex]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /invalid regex/);
    assert.equal(run(["--bogus"]).status, 2);
  } finally {
    rmSync(broken, { recursive: true, force: true });
    rmSync(badRegex, { recursive: true, force: true });
  }
});

test("--baseline --check exits 1 on a stale committed baseline", () => {
  const root = fixtureTree({ "apps/kavach-api/src/auth/verify.ts": VERIFIER });
  try {
    mkdirSync(dirname(join(root, BASELINE_PATH)), { recursive: true });
    writeFileSync(join(root, BASELINE_PATH), "{}\n");
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
