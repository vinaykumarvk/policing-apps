// ADR-006 Phase 0 / P0-04 conformance checker tests (docs/spec/adr006-p0/phased-plan.yaml P0-04 generated_tests).
// Run: node --test scripts/__tests__/check-platform-conformance.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { BASELINE_PATH, CAT, CONFORMANCE_PATH, SCHEMA_PATH, buildBaseline, render, withoutEvidence } from "../check-platform-conformance.mjs";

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
// P3-03 (D-P3-3): evidence file:line pointers drift with every edit, so the committed P0 file is compared without them;
// every service, kind/path, result, reason and the summary must still match it exactly.
test("--baseline prints sorted 2-space JSON with a trailing newline, byte-identical across runs; the committed file matches apart from evidence locations", () => {
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.endsWith("}\n"));
  assert.equal(run(["--baseline"]).stdout, first.stdout);
  assert.equal(render(buildBaseline(REPO)), first.stdout);
  const committed = JSON.parse(readFileSync(join(REPO, BASELINE_PATH), "utf8"));
  assert.deepEqual(committed.services.map((r) => r.service_id), base.services.map((r) => r.service_id));
  for (const r of base.services) assert.deepEqual(row(committed, r.service_id).results, r.results, r.service_id);
  assert.equal(render(withoutEvidence(committed)), render(withoutEvidence(base)));
  assert.equal(run(["--baseline", "--check"]).status, 0);
});

test("withoutEvidence drops only the evidence arrays", () => {
  const stripped = withoutEvidence(base);
  assert.equal(stripped.services.length, base.services.length);
  for (const r of base.services) {
    const s = row(stripped, r.service_id);
    assert.deepEqual(s.results, r.results);
    assert.equal(s.kind, r.kind);
    assert.equal(s.path, r.path);
    for (const [id, d] of Object.entries(r.details)) {
      assert.ok(!("evidence" in s.details[id]), `${r.service_id} ${id}`);
      assert.equal(s.details[id].reason, d.reason);
    }
  }
  assert.deepEqual(stripped.summary, base.summary);
});

test("baseline has no absolute paths or timestamps", () => {
  assert.ok(!/\/Users\/|\/home\/|[A-Z]:\\\\/.test(first.stdout));
  assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(first.stdout));
});

test("default REPORT mode exits 0 despite known gaps", () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /REPORT mode/);
  // Gaps still open (CF-TRACE, hard gate phase 7); the CF-NO-LOCAL-LOGIN gap this used to show is closed by the P1-09
  // drops, the CF-EVENT-ENVELOPE / CF-AUDIT gaps by P4-04 (audit.event.v1 in every producer), and kavach's CCTNS query
  // replica is external since catalogue amendment 1.3.0.
  assert.match(r.stdout, /FAIL \S+ CF-TRACE/);
  assert.doesNotMatch(r.stdout, /FAIL \S+ CF-NO-LOCAL-LOGIN/);
  // Phase 5 services (catalogue 1.4.0) are placeholders until P5-03 / P5-04 build them; those phases enforce these rules
  // for entity-registry, read-models and search in their own CI --enforce step.
  assert.doesNotMatch(r.stdout, /FAIL (?!entity-registry |read-models |search )\S+ CF-(EVENT-ENVELOPE|AUDIT|NO-CROSS-DB)/);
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
  // a backend counts once its directory exists (catalogue 1.4.0 registers Phase 5 backends before they are built)
  const exists = (r) => existsSync(join(REPO, r));
  for (const s of services.services.filter((x) => x.origin?.kind === "repo-path" && refs(x).some((r) => backend.test(r) && exists(r))))
    assert.ok(row(base, s.id), s.id);
});

// Phase 1 (catalogue 1.1.0, B-P1-08-1): kavach's own HS256 sessions are gone (P1-06) and P1-09 drops every per-app
// session table (kavach 016 drops the 015 session_revocation table), so all four domains pass CF-NO-LOCAL-LOGIN
// (B-P1-08-1 (b)). Every domain verifies through api-core createPlatformTokenAuth -> authz verifyAccessToken.
test("known facts: the four domains pass CF-NO-LOCAL-LOGIN after the P1-09 drops; identity-postings passes CF-TOKEN as issuer", () => {
  for (const id of ["dopams", "forensic", "social-media", "kavach"]) {
    const r = row(base, id);
    assert.equal(r.results["CF-TOKEN"], "pass", id);
    assert.equal(r.results["CF-NO-LOCAL-LOGIN"], "pass", id);
    assert.ok(!r.details["CF-NO-LOCAL-LOGIN"].evidence.some((e) => /\/migrations\//.test(e)), id);
  }
  const ip = row(base, "identity-postings");
  assert.equal(ip.results["CF-TOKEN"], "pass");
  assert.equal(ip.results["CF-NO-LOCAL-LOGIN"], "n/a");
  assert.ok(ip.details["CF-TOKEN"].evidence.some((e) => e.startsWith("packages/authz/src/access-token.ts:")));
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
  // The authz verifiers (delegation + access token) and the api-core platform-token middleware that domains reach
  // them through. pinnedVerifier:false unpins both authz verifiers.
  for (const lib of ["packages/authz/src/delegation.ts", "packages/authz/src/access-token.ts", "packages/api-core/src/auth/platform-token-auth.ts"]) {
    mkdirSync(dirname(join(root, lib)), { recursive: true });
    const real = readFileSync(join(REPO, lib), "utf8");
    writeFileSync(join(root, lib), pinnedVerifier ? real : real.replaceAll(`algorithms: ["EdDSA"]`, `algorithms: ["HS256"]`));
  }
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

test("fixture: a domain on api-core createPlatformTokenAuth passes CF-TOKEN only while api-core calls the pinned authz verifyAccessToken", () => {
  const MW = `import { createPlatformTokenAuth } from "@puda/api-core";\nexport const a = createPlatformTokenAuth;\n`;
  const ok = fixtureTree({ "apps/kavach-api/src/auth/session.ts": MW });
  const bypass = fixtureTree({ "apps/kavach-api/src/auth/session.ts": MW });
  const unpinned = fixtureTree({ "apps/kavach-api/src/auth/session.ts": MW }, { pinnedVerifier: false });
  const noTyp = fixtureTree({ "apps/kavach-api/src/auth/session.ts": MW });
  try {
    const mw = join(bypass, "packages/api-core/src/auth/platform-token-auth.ts");
    writeFileSync(mw, readFileSync(mw, "utf8").replaceAll("await verifyAccessToken(", "await localVerify("));
    const at = join(noTyp, "packages/authz/src/access-token.ts");
    writeFileSync(at, readFileSync(at, "utf8").replace("header.typ !== ACCESS_TOKEN_TYP", "false"));
    const g = row(baselineOf(ok), "kavach");
    assert.equal(g.results["CF-TOKEN"], "pass");
    assert.ok(g.details["CF-TOKEN"].evidence.includes("apps/kavach-api/src/auth/session.ts:1"));
    assert.equal(row(baselineOf(bypass), "kavach").results["CF-TOKEN"], "fail");
    assert.equal(row(baselineOf(unpinned), "kavach").results["CF-TOKEN"], "fail");
    assert.equal(row(baselineOf(noTyp), "kavach").results["CF-TOKEN"], "fail");
  } finally {
    for (const d of [ok, bypass, unpinned, noTyp]) rmSync(d, { recursive: true, force: true });
  }
});

test("fixture: foreign database env fails CF-NO-CROSS-DB, own-only passes, bare DATABASE_URL is unknown, external prefix never decides", () => {
  // CCTNS_ is owned by case-fir; CCTNS_QUERY_ is an external replica (amendment 1.3.0) and the longest prefix wins.
  const foreign = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = [process.env.KAVACH_DATABASE_URL, process.env.CCTNS_DATABASE_URL];\n" });
  const external = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = [process.env.KAVACH_DATABASE_URL, process.env.CCTNS_QUERY_DATABASE_URL];\n" });
  const own = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = process.env.KAVACH_DATABASE_URL;\n" });
  const bare = fixtureTree({ "apps/kavach-api/src/config.ts": "export const u = process.env.DATABASE_URL;\n" });
  try {
    assert.equal(row(baselineOf(foreign), "kavach").results["CF-NO-CROSS-DB"], "fail");
    assert.equal(row(baselineOf(own), "kavach").results["CF-NO-CROSS-DB"], "pass");
    assert.equal(row(baselineOf(bare), "kavach").results["CF-NO-CROSS-DB"], "unknown");
    assert.equal(row(baselineOf(external), "kavach").results["CF-NO-CROSS-DB"], "pass");
  } finally {
    for (const d of [foreign, external, own, bare]) rmSync(d, { recursive: true, force: true });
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
    writeFileSync(join(root, BASELINE_PATH), "not json\n");
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 1);
    // fresh output passes; moving only evidence still passes; any changed result, reason or summary count fails
    const fresh = JSON.parse(run(["--baseline", "--root", root]).stdout);
    writeFileSync(join(root, BASELINE_PATH), render(fresh));
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 0);
    const moved = structuredClone(fresh);
    for (const r of moved.services) for (const d of Object.values(r.details)) d.evidence = ["elsewhere.ts:1"];
    writeFileSync(join(root, BASELINE_PATH), render(moved));
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 0);
    const k = row(fresh, "kavach");
    const flipped = structuredClone(fresh);
    row(flipped, "kavach").results["CF-TOKEN"] = k.results["CF-TOKEN"] === "pass" ? "fail" : "pass";
    writeFileSync(join(root, BASELINE_PATH), render(flipped));
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 1);
    const reworded = structuredClone(fresh);
    row(reworded, "kavach").details["CF-TOKEN"].reason += " (edited)";
    writeFileSync(join(root, BASELINE_PATH), render(reworded));
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 1);
    const recounted = structuredClone(fresh);
    recounted.summary["CF-TOKEN"].pass += 1;
    writeFileSync(join(root, BASELINE_PATH), render(recounted));
    assert.equal(run(["--baseline", "--check", "--root", root]).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- ENFORCE mode (ADR-006 Phase 1, P1-08)
// Enforce fixtures pin their own minimal verifier modules (the authz-verifier-pinned markers of catalogue 1.1.0), so the
// mechanics of --enforce are tested independently of how packages/authz is written today.
const PINNED = [
  `import { createRemoteJWKSet, jwtVerify } from "jose";`,
  `export const DELEGATION_TOKEN_TYP = "dlg+jwt";`,
  `export const verify = (t, url) =>`,
  `  jwtVerify(t, createRemoteJWKSet(new URL(url)), { algorithms: ["EdDSA"], typ: DELEGATION_TOKEN_TYP });`,
].join("\n");
const PINNED_AT = [
  `import { compactVerify } from "jose";`,
  `export const ACCESS_TOKEN_TYP = "at+jwt";`,
  `export async function verifyAccessToken(token, opts, header) {`,
  `  if (header.alg !== "EdDSA" || typeof header.kid !== "string") return false;`,
  `  await compactVerify(token, opts.jwks, { algorithms: ["EdDSA"] });`,
  `  if (header.typ !== ACCESS_TOKEN_TYP) return false;`,
  `  return true;`,
  `}`,
].join("\n");
const LOGIN_ROUTE = `export function reg(app) { app.post("/api/v1/auth/login", async () => ({})); }\n`;
const SECRET_USE = `export const s = process.env.JWT_SECRET;\n`;
const ENF = ["--enforce", "CF-TOKEN,CF-NO-LOCAL-LOGIN"];

function enforceTree(files) {
  const root = fixtureTree(files);
  writeFileSync(join(root, "packages/authz/src/delegation.ts"), PINNED);
  writeFileSync(join(root, "packages/authz/src/access-token.ts"), PINNED_AT);
  return root;
}
const clean = (svc) => ({ [`apps/${svc}-api/src/auth/verify.ts`]: VERIFIER });

test("enforce: clean fixture exits 0 and lists every (service, rule) it checked", () => {
  const root = enforceTree({ ...clean("kavach"), ...clean("dopams") });
  try {
    const r = run([...ENF, "--services", "dopams,kavach", "--root", root]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ENFORCE mode/);
    for (const s of ["dopams", "kavach"]) for (const c of ["CF-TOKEN", "CF-NO-LOCAL-LOGIN"]) assert.match(r.stdout, new RegExp(`ok   ${s} ${c}: pass`));
    assert.match(r.stdout, /ENFORCE OK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enforce: a local /login route re-added to dopams exits 1 (CF-NO-LOCAL-LOGIN), with the evidence line", () => {
  const root = enforceTree({ ...clean("dopams"), "apps/dopams-api/src/app.ts": LOGIN_ROUTE });
  try {
    const r = run([...ENF, "--services", "dopams", "--root", root]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /FAIL dopams CF-NO-LOCAL-LOGIN: .*\[apps\/dopams-api\/src\/app\.ts:1\]/);
    assert.match(r.stdout, /ENFORCE FAILED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enforce: a local token secret fails CF-TOKEN; enforcing only CF-TOKEN still exits 1", () => {
  const root = enforceTree({ ...clean("forensic"), "apps/forensic-api/src/config.ts": SECRET_USE });
  try {
    const r = run(["--enforce", "CF-TOKEN", "--services", "forensic", "--root", root]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /FAIL forensic CF-TOKEN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enforce: only listed services and listed rules decide the exit code", () => {
  // social-media has a local login route, kavach is clean; CF-SCOPE fails for kavach but is not enforced.
  const root = enforceTree({ ...clean("kavach"), ...clean("social-media"), "apps/social-media-api/src/routes/auth.ts": LOGIN_ROUTE });
  try {
    assert.equal(run([...ENF, "--services", "kavach", "--root", root]).status, 0);
    assert.equal(run(["--enforce", "CF-TOKEN", "--services", "social-media", "--root", root]).status, 0);
    assert.equal(run(["--enforce", "CF-NO-LOCAL-LOGIN", "--services", "social-media", "--root", root]).status, 1);
    assert.equal(run([...ENF, "--services", "kavach,social-media", "--root", root]).status, 1);
    const report = run(["--root", root]);
    assert.equal(report.status, 0, "REPORT mode still never fails on gaps");
    assert.match(report.stdout, /FAIL social-media CF-NO-LOCAL-LOGIN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enforce: a listed service with no backend in the tree cannot pass (exit 1)", () => {
  const root = enforceTree(clean("kavach"));
  try {
    const r = run([...ENF, "--services", "kavach,search", "--root", root]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL search CF-TOKEN: not assessed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enforce: argument errors exit 2 (unknown rule, unknown service, half a pair, with --baseline, empty list)", () => {
  for (const args of [
    ["--enforce", "CF-NOPE", "--services", "kavach"],
    ["--enforce", "CF-TOKEN", "--services", "no-such-service"],
    ["--enforce", "CF-TOKEN"],
    ["--services", "kavach"],
    ["--enforce", "CF-TOKEN", "--services", "kavach", "--baseline"],
    ["--enforce", ",", "--services", "kavach"],
  ]) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(" ")} -> ${r.status} ${r.stderr}`);
  }
});

test("enforce on the unmodified repo: CF-TOKEN passes for dopams, forensic, social-media and kavach (plan P1-08)", () => {
  const r = run(["--enforce", "CF-TOKEN", "--services", "dopams,forensic,social-media,kavach"]);
  assert.equal(r.status, 0, r.stdout);
});

// ---------------------------------------------------------------- dropped session tables (P1-08, needed after P1-09)
const KV = "apps/kavach-api/migrations";
const CREATE = "CREATE TABLE IF NOT EXISTS kavach.session_revocation (jti text);\n";

function noLocalLogin(files) {
  const root = enforceTree({ ...clean("kavach"), ...files });
  try {
    const k = row(baselineOf(root), "kavach");
    return { result: k.results["CF-NO-LOCAL-LOGIN"], evidence: k.details["CF-NO-LOCAL-LOGIN"].evidence };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("dropped table: a session table dropped by a later migration of the same service is no longer evidence", () => {
  assert.equal(noLocalLogin({ [`${KV}/001_auth.sql`]: CREATE }).result, "fail");
  assert.deepEqual(
    noLocalLogin({ [`${KV}/001_auth.sql`]: CREATE, [`${KV}/020_drop.sql`]: "DROP TABLE IF EXISTS kavach.session_revocation;\n" }),
    { result: "pass", evidence: ["apps/kavach-api/src/auth/verify.ts:1"] },
  );
  // quoted names, upper case, several tables in one statement
  assert.equal(
    noLocalLogin({ [`${KV}/001_auth.sql`]: CREATE, [`${KV}/020_drop.sql`]: 'DROP TABLE other_t, "KAVACH"."SESSION_REVOCATION" CASCADE;\n' }).result,
    "pass",
  );
});

test("dropped table: an earlier drop, a commented-out drop, another table or another service's drop does not count", () => {
  const cases = {
    earlier: { [`${KV}/001_drop.sql`]: "DROP TABLE IF EXISTS kavach.session_revocation;\n", [`${KV}/002_auth.sql`]: CREATE },
    commented: { [`${KV}/001_auth.sql`]: CREATE, [`${KV}/020_drop.sql`]: "-- DROP TABLE kavach.session_revocation;\n/* DROP TABLE kavach.session_revocation; */\n" },
    otherTable: { [`${KV}/001_auth.sql`]: CREATE, [`${KV}/020_drop.sql`]: "DROP TABLE kavach.session_revocation_archive;\n" },
    otherService: { [`${KV}/001_auth.sql`]: CREATE, "apps/dopams-api/migrations/999_drop.sql": "DROP TABLE kavach.session_revocation;\n" },
  };
  for (const [name, files] of Object.entries(cases)) {
    const r = noLocalLogin(files);
    assert.equal(r.result, "fail", name);
    assert.ok(r.evidence.some((e) => e.startsWith(`${KV}/00`)), `${name}: ${r.evidence}`);
  }
});

test("dropped table: re-created after the drop counts again; a second live CREATE in the same file still counts", () => {
  const recreated = noLocalLogin({
    [`${KV}/001_auth.sql`]: CREATE,
    [`${KV}/020_drop.sql`]: "DROP TABLE kavach.session_revocation;\n",
    [`${KV}/030_back.sql`]: CREATE,
  });
  assert.deepEqual(recreated, { result: "fail", evidence: [`${KV}/030_back.sql:1`] });
  const sameFile = noLocalLogin({
    [`${KV}/001_auth.sql`]: `${CREATE}CREATE TABLE auth_session_activity (jti text);\n`,
    [`${KV}/020_drop.sql`]: "DROP TABLE kavach.session_revocation;\n",
  });
  assert.deepEqual(sameFile, { result: "fail", evidence: [`${KV}/001_auth.sql:2`] });
});

test("enforce with --root on a dropped-table tree: CF-NO-LOCAL-LOGIN exits 0 once the drop exists, 1 before", () => {
  const before = enforceTree({ ...clean("kavach"), [`${KV}/015_auth.sql`]: CREATE });
  const after = enforceTree({ ...clean("kavach"), [`${KV}/015_auth.sql`]: CREATE, [`${KV}/030_drop.sql`]: "DROP TABLE IF EXISTS kavach.session_revocation;\n" });
  try {
    assert.equal(run([...ENF, "--services", "kavach", "--root", before]).status, 1);
    assert.equal(run([...ENF, "--services", "kavach", "--root", after]).status, 0);
  } finally {
    rmSync(before, { recursive: true, force: true });
    rmSync(after, { recursive: true, force: true });
  }
});
