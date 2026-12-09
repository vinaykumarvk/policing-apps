// ADR-006 P0-05 freeze guardrail tests: the checker passes on the repo and on the fixture base tree, and each negative
// fixture tree fails with exactly its reason code.
// Fixtures: scripts/__fixtures__/platform-catalogue/base is a complete, valid tree (catalogue + lock + one backend);
// every other directory there is an overlay copied on top of base to make one negative tree.
// Run: node --test scripts/__tests__/check-platform-catalogue.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CAT, LOCKED_FILES, LOCK_PATH, backendDirs, buildLock, checkTree, scanText } from "../check-platform-catalogue.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIX = join(REPO, "scripts/__fixtures__/platform-catalogue");
const SCRIPT = join(REPO, "scripts/check-platform-catalogue.mjs");
const TMP = mkdtempSync(join(tmpdir(), "platform-catalogue-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
let n = 0;
/** A fresh tree: fixture base, plus the named overlay on top. */
function tree(overlay) {
  const dir = join(TMP, `t${n++}`);
  cpSync(join(FIX, "base"), dir, { recursive: true });
  if (overlay) cpSync(join(FIX, overlay), dir, { recursive: true });
  return dir;
}
const codes = (stderr) => [...new Set([...stderr.matchAll(/^FAIL (\S+)/gm)].map((m) => m[1]))].sort();

test("positive: the checker exits 0 on the repo", () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /check-platform-catalogue: OK/);
});

test("positive: the fixture base tree is clean (and --root resolves relative paths)", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", "scripts/__fixtures__/platform-catalogue/base"], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(checkTree(join(FIX, "base")).problems, []);
});

for (const [overlay, code, where] of [
  ["unregistered-app", "UNREGISTERED_BACKEND", /apps\/rogue-api/],
  ["unknown-topic", "UNKNOWN_TOPIC", /apps\/demo-api\/src\/rogue\.ts:2 .*rogue\.thing\.v1/],
  ["unlisted-url", "UNLISTED_HTTP_ENV", /apps\/demo-api\/src\/rogue\.ts:2 .*ROGUE_API_URL/],
  ["stale-lock", "LOCK_STALE", /platform-catalogue\/services\.json .*catalogue_version 1\.0\.0/],
]) {
  test(`negative fixture ${overlay}: exit 1 with reason code ${code} only`, () => {
    const r = run("--root", tree(overlay));
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual(codes(r.stderr), [code]);
    assert.match(r.stderr, where);
  });
}

test("negative: any byte change to a locked catalogue file (a trailing newline) is LOCK_STALE, for every locked file", () => {
  for (const f of LOCKED_FILES) {
    const dir = tree();
    appendFileSync(join(dir, CAT, f), "\n");
    const r = run("--root", dir);
    assert.equal(r.status, 1, f);
    assert.deepEqual(codes(r.stderr), ["LOCK_STALE"], f);
    assert.match(r.stderr, new RegExp(`${f.replace(".", "\\.")} sha256`));
  }
});

test("negative: the repo's own catalogue, copied with its lock, goes LOCK_STALE when services.json changes", () => {
  const dir = join(TMP, `repo-cat-${n++}`);
  mkdirSync(join(dir, CAT), { recursive: true });
  for (const f of [...LOCKED_FILES, "catalogue.lock.json"]) cpSync(join(REPO, CAT, f), join(dir, CAT, f));
  assert.equal(run("--root", dir).status, 0);
  appendFileSync(join(dir, CAT, "services.json"), "\n");
  const r = run("--root", dir);
  assert.equal(r.status, 1);
  assert.deepEqual(codes(r.stderr), ["LOCK_STALE"]);
});

test("--write-lock: refuses (LOCK_NO_BUMP) without a version bump; a bump re-locks and the tree is clean again", () => {
  const dir = tree("stale-lock");
  const same = run("--root", dir, "--write-lock", "1.0.0");
  assert.equal(same.status, 1);
  assert.match(same.stderr, /^FAIL LOCK_NO_BUMP /m);
  const bumped = run("--root", dir, "--write-lock", "1.1.0");
  assert.equal(bumped.status, 0, bumped.stderr);
  const lock = JSON.parse(readFileSync(join(dir, LOCK_PATH), "utf8"));
  assert.deepEqual(lock, buildLock(dir, "1.1.0"));
  assert.deepEqual(Object.keys(lock.files), [...LOCKED_FILES].sort());
  assert.equal(run("--root", dir).status, 0);
});

test("negative: a lock naming an extra file, or missing one, is LOCK_STALE", () => {
  const dir = tree();
  const lock = JSON.parse(readFileSync(join(dir, LOCK_PATH), "utf8"));
  writeFileSync(join(dir, LOCK_PATH), JSON.stringify({ ...lock, files: { ...lock.files, "extra.json": "00" } }));
  assert.deepEqual(codes(run("--root", dir).stderr), ["LOCK_STALE"]);
  delete lock.files["events.json"];
  writeFileSync(join(dir, LOCK_PATH), JSON.stringify(lock));
  assert.deepEqual(codes(run("--root", dir).stderr), ["LOCK_STALE"]);
});

test("negative: an allowlist entry past its expires_in_phase is ALLOWLIST_EXPIRED", () => {
  const dir = tree();
  const p = join(dir, CAT, "http-allowlist.json");
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), current_phase: 4 }));
  assert.equal(run("--root", dir, "--write-lock", "2.0.0").status, 0);
  const r = run("--root", dir);
  assert.equal(r.status, 1);
  assert.deepEqual(codes(r.stderr), ["ALLOWLIST_EXPIRED"]);
  assert.match(r.stderr, /PEER_API_URL .*expired in phase 4/);
});

test("backend dirs: apps/*-api, apps/platform-api, domains/*-api, domains/*/api; registration by ref, ancestor ref or excluded[]", () => {
  const dir = tree();
  for (const d of ["apps/platform-api", "apps/demo-ui", "domains/iq-api/src", "domains/kb/api/src", "domains/kb/web"]) mkdirSync(join(dir, d), { recursive: true });
  assert.deepEqual(backendDirs(dir), ["apps/demo-api", "apps/platform-api", "domains/iq-api", "domains/kb/api"]);
  assert.deepEqual(checkTree(dir).problems.map((p) => p.where), ["apps/platform-api", "domains/iq-api", "domains/kb/api"]);
  const svc = join(dir, CAT, "services.json");
  const doc = JSON.parse(readFileSync(svc, "utf8"));
  doc.services.push({ id: "iq", origin: { kind: "external-repo", ref: "elsewhere", refs: ["domains/iq-api"] } });
  doc.services.push({ id: "kb", origin: { kind: "external-repo", ref: "elsewhere", refs: ["domains/kb"] } });
  doc.excluded.push({ path: "apps/platform-api" });
  writeFileSync(svc, JSON.stringify(doc));
  assert.deepEqual(checkTree(dir).problems.map((p) => p.code), ["LOCK_STALE"]);
});

test("scanText: topic constants/literals, derived DLQs and HTTP env reads in every supported form; prose ignored", () => {
  const { topics, envs } = scanText(
    [
      'export const A_TOPIC: string = "a.b.v1";',
      "const B_TOPIC = `x.${env}.v1`;", // template with interpolation: not a literal
      'consumer.subscribe({ topic: "c.d.v1" });',
      'admin.fetchOffsets({ topics: ["e.f.v1", "e.f.v1.dlq"] });',
      'const card = { topic: "Billing questions" };', // UI prose, not a kafka topic
      'const u = process.env["X_API_URL"] ?? process.env.Y_BASE_URL;',
      "const { Z_API_URL, DATABASE_URL: db } = process.env;",
      "const notUrl = process.env.API_URL_TIMEOUT;",
    ].join("\n"),
  );
  assert.deepEqual(topics.map((t) => [t.value, t.line]), [["a.b.v1", 1], ["c.d.v1", 3], ["e.f.v1", 4], ["e.f.v1.dlq", 4]]);
  assert.deepEqual(envs.map((e) => [e.name, e.line]).sort(), [["X_API_URL", 6], ["Y_BASE_URL", 6], ["Z_API_URL", 7]]);
});

test("DLQ topics are derived: <topic>.dlq passes, an unknown .dlq does not", () => {
  const dir = tree();
  writeFileSync(join(dir, "apps/demo-api/src/dlq.ts"), 'export const X = { topics: ["demo.thing.v1.dlq", "other.thing.v1.dlq"] };\n');
  const p = checkTree(dir).problems;
  assert.deepEqual(p.map((x) => [x.code, x.where]), [["UNKNOWN_TOPIC", "apps/demo-api/src/dlq.ts:1"]]);
  assert.match(p[0].detail, /other\.thing\.v1\.dlq/);
});

test("node_modules and dist are not scanned; files outside src/ are not scanned", () => {
  const dir = tree();
  for (const d of ["apps/demo-api/node_modules/x/src", "apps/demo-api/src/dist", "apps/demo-api/scripts"]) {
    mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, d, "x.ts"), 'export const R_TOPIC = "rogue.v1"; process.env.ROGUE_API_URL;\n');
  }
  assert.deepEqual(checkTree(dir).problems, []);
});

test("usage and input errors exit 2", () => {
  assert.equal(run("--bogus").status, 2);
  assert.equal(run("--root").status, 2);
  const dir = tree();
  rmSync(join(dir, CAT, "events.json"));
  const r = run("--root", dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /missing .*events\.json/);
  writeFileSync(join(dir, CAT, "events.json"), "{not json");
  assert.equal(run("--root", dir).status, 2);
});

test("output is deterministic: no absolute paths, same bytes twice", () => {
  const dir = tree("unknown-topic");
  const a = run("--root", dir);
  const b = run("--root", dir);
  assert.equal(a.stderr, b.stderr);
  assert.ok(!a.stderr.includes(TMP), "stderr must use tree-relative paths");
});
