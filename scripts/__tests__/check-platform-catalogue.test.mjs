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
import {
  ALLOWLIST_KINDS,
  ALLOWLIST_PATH,
  CAT,
  HTTP_ENV_HELPERS,
  LOCKED_FILES,
  LOCK_PATH,
  backendDirs,
  buildLock,
  checkTree,
  isHttpEnv,
  scanText,
  usedByCovers,
} from "../check-platform-catalogue.mjs";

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
  // The allowlist's readers come along, or every used_by would be ALLOWLIST_STALE in this tree.
  const allowlist = JSON.parse(readFileSync(join(REPO, ALLOWLIST_PATH), "utf8"));
  for (const u of allowlist.entries.flatMap((e) => e.used_by)) cpSync(join(REPO, u), join(dir, u), { recursive: true });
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

// ---- D-P4-5: every *_URL env read, through every read pattern, must match an allowlist used_by ----

test("scanText D-P4-5: each read pattern finds any *_URL name (direct, env[...], destructured, optUrl/need helpers)", () => {
  const cases = [
    ["process.env.X", "export const a = process.env.SVC_URL;", "SVC_URL"],
    ['process.env["X"]', 'export const a = process.env["SVC_ENDPOINT_URL"];', "SVC_ENDPOINT_URL"],
    ["process.env['X'] spaced", "export const a = process.env[ 'SVC_URL' ];", "SVC_URL"],
    ["env.X (parameter)", "export const f = (env: NodeJS.ProcessEnv) => env.ANALYTICS_URL;", "ANALYTICS_URL"],
    ["env?.X", "export const f = (env?: Record<string, string>) => env?.SVC_URL;", "SVC_URL"],
    ['env["X"]', 'export const f = (env: Record<string, string>) => env["PEER_BASE_URL"];', "PEER_BASE_URL"],
    ["destructured from process.env", "const { HOOK_URL } = process.env;", "HOOK_URL"],
    ["destructured from env, renamed", "const { NOTIFY_URL: notify, PORT } = env;", "NOTIFY_URL"],
    ['optUrl(env, "X") helper', 'const o = { ...optUrl(env, "PLATFORM_API_URL", "platformApiUrl") };', "PLATFORM_API_URL"],
    ['need("X") helper', 'const base = need("CCTNS_SIM_BASE_URL");', "CCTNS_SIM_BASE_URL"],
    ["need('X') helper, spaced", "const base = need( 'HOOK_URL' );", "HOOK_URL"],
    ['optUrl(cfg.env, "X") helper', 'optUrl(cfg.env, "SVC_URL", "k");', "SVC_URL"],
  ];
  for (const [label, src, name] of cases) {
    assert.deepEqual(scanText(src).envs.map((e) => e.name), [name], label);
  }
  for (const h of HTTP_ENV_HELPERS) assert.deepEqual(scanText(`${h}("H_URL");`).envs.map((e) => e.name), ["H_URL"], h);
  assert.ok(HTTP_ENV_HELPERS.includes("optUrl") && HTTP_ENV_HELPERS.includes("need"));
});

test("scanText D-P4-5: exclusions (*DATABASE_URL, *JWKS_URL, *REDIS_URL, VITE_*, PLATFORM_LOGIN_URL), non-URL names, constants", () => {
  const src = [
    "const a = process.env.DATABASE_URL ?? env.KAVACH_DATABASE_URL;",
    'const b = need("CCTNS_DATABASE_URL"); const c = env.PLATFORM_TOKEN_JWKS_URL;',
    "const d = process.env.REDIS_URL ?? env.CACHE_REDIS_URL;",
    "const e = import.meta.env.VITE_API_BASE_URL;",
    'const f = process.env.PLATFORM_LOGIN_URL; const g = need("KAFKA_BROKERS");',
    'const h = process.env.API_URL_TIMEOUT; const YOUTUBE_SEARCH_URL = "https://example.test/search";',
    "const i = process.env.url_lower; const j = need(name);",
  ].join("\n");
  assert.deepEqual(scanText(src).envs, []);
  for (const n of ["ANALYTICS_URL", "CCTNS_SIM_BASE_URL", "NIDAAN_API_URL", "X_ENDPOINT_URL", "DATABASE_URL_PROXY_URL"]) assert.ok(isHttpEnv(n), n);
  for (const n of ["DATABASE_URL", "X_JWKS_URL", "REDIS_URL", "VITE_X_URL", "PLATFORM_LOGIN_URL", "X_URL_TIMEOUT"]) assert.ok(!isHttpEnv(n), n);
});

/** A base tree whose allowlist is replaced by `entries` (and re-locked), plus `files` written under the tree. */
function allowTree(entries, files = {}) {
  const dir = tree();
  const p = join(dir, ALLOWLIST_PATH);
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), entries }));
  writeFileSync(join(dir, LOCK_PATH), JSON.stringify(buildLock(dir, "9.0.0")));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const PEER = { env: "PEER_API_URL", kind: "service-to-service", expires_in_phase: 4, used_by: ["apps/demo-api/src/index.ts"] };
const problems = (dir) => checkTree(dir).problems.map((p) => [p.code, p.where]);

test("used_by (file): a registered env read in a file its used_by does not list is UNLISTED_HTTP_ENV, for every read pattern", () => {
  const reads = [
    "export const x = process.env.PEER_API_URL;",
    'export const x = process.env["PEER_API_URL"];',
    "export const x = (env: NodeJS.ProcessEnv) => env.PEER_API_URL;",
    "const { PEER_API_URL } = process.env;",
    'declare function optUrl(e: unknown, n: string): string; export const x = optUrl(process.env, "PEER_API_URL");',
    'declare function need(n: string): string; export const x = need("PEER_API_URL");',
  ];
  for (const body of reads) {
    const dir = allowTree([PEER], { "apps/demo-api/src/elsewhere.ts": body });
    const p = checkTree(dir).problems;
    assert.deepEqual(p.map((x) => [x.code, x.where.replace(/:\d+$/, "")]), [["UNLISTED_HTTP_ENV", "apps/demo-api/src/elsewhere.ts"]], body);
    assert.match(p[0].detail, /PEER_API_URL \(service-to-service\) may only be read by its used_by \[apps\/demo-api\/src\/index\.ts\]/);
  }
  // The same reads in the listed file are fine.
  assert.deepEqual(problems(allowTree([PEER], { "apps/demo-api/src/index.ts": reads.join("\n") })), []);
});

test("used_by (directory prefix ending in '/'): covers every file below it, nothing beside it; a prefix without '/' is a file path", () => {
  const entry = { env: "SIM_BASE_URL", kind: "external", used_by: ["apps/demo-api/src/sim/"] };
  const read = 'declare function need(n: string): string; export const b = need("SIM_BASE_URL");\n';
  assert.deepEqual(problems(allowTree([PEER, entry], { "apps/demo-api/src/sim/a.ts": read, "apps/demo-api/src/sim/deep/b.ts": read })), []);
  assert.deepEqual(problems(allowTree([PEER, entry], { "apps/demo-api/src/sim/a.ts": read, "apps/demo-api/src/simulator.ts": read })), [
    ["UNLISTED_HTTP_ENV", "apps/demo-api/src/simulator.ts:1"],
  ]);
  assert.ok(usedByCovers("apps/x/src/", "apps/x/src/a/b.ts"));
  assert.ok(!usedByCovers("apps/x/src", "apps/x/src/a.ts"));
  assert.ok(!usedByCovers("apps/x/src/a.ts", "apps/x/src/a.ts.bak"));
});

test("UNLISTED_HTTP_ENV: an unregistered *_URL name (any prefix, e.g. *_ENDPOINT_URL or bare *_URL) through a helper", () => {
  const dir = allowTree([PEER], { "apps/demo-api/src/hook.ts": 'declare function need(n: string): string;\nexport const h = need("ROGUE_HOOK_URL");\nexport const e = process.env.ROGUE_ENDPOINT_URL;\n' });
  const p = checkTree(dir).problems;
  assert.deepEqual(p.map((x) => [x.code, x.where]), [["UNLISTED_HTTP_ENV", "apps/demo-api/src/hook.ts:2"], ["UNLISTED_HTTP_ENV", "apps/demo-api/src/hook.ts:3"]]);
  assert.match(p[0].detail, /need\("ROGUE_HOOK_URL"\): ROGUE_HOOK_URL is not in .*http-allowlist\.json/);
});

test("tests, mocks and fixtures under src/ are not runtime egress; .test/.spec/.d.ts files neither", () => {
  const read = "export const x = process.env.ROGUE_API_URL;\n";
  const dir = allowTree([PEER], {
    "apps/demo-api/src/__tests__/a.ts": read,
    "apps/demo-api/src/__mocks__/a.ts": read,
    "apps/demo-api/src/fixtures/a.ts": read,
    "apps/demo-api/src/a.test.ts": read,
    "apps/demo-api/src/a.spec.mts": read,
    "apps/demo-api/src/env.d.ts": "declare const x: typeof process.env.ROGUE_API_URL;\n",
  });
  assert.deepEqual(problems(dir), []);
});

test("ALLOWLIST_STALE: a used_by entry (file or prefix) that no longer reads its env; the other used_by stays fine", () => {
  const sim = { env: "SIM_BASE_URL", kind: "external", used_by: ["apps/demo-api/src/sim/", "apps/demo-api/src/worker.ts", "apps/gone-api/src/"] };
  const dir = allowTree([PEER, sim], {
    "apps/demo-api/src/sim/a.ts": 'declare function need(n: string): string; export const b = need("SIM_BASE_URL");\n',
    "apps/demo-api/src/worker.ts": "export const unrelated = 1; // read moved away\n",
  });
  const p = checkTree(dir).problems;
  assert.deepEqual(p.map((x) => x.code), ["ALLOWLIST_STALE", "ALLOWLIST_STALE"]);
  assert.match(p[0].detail, /SIM_BASE_URL used_by apps\/demo-api\/src\/worker\.ts no longer reads/);
  assert.match(p[1].detail, /SIM_BASE_URL used_by apps\/gone-api\/src\/ no longer reads/);
  // An entry whose readers are all gone is stale too (the base read of PEER_API_URL removed).
  const gone = allowTree([PEER], { "apps/demo-api/src/index.ts": 'export const DEMO_TOPIC = "demo.thing.v1";\n' });
  assert.deepEqual(problems(gone), [["ALLOWLIST_STALE", ALLOWLIST_PATH]]);
  // The CLI reports it with the code.
  const r = run("--root", gone);
  assert.equal(r.status, 1);
  assert.deepEqual(codes(r.stderr), ["ALLOWLIST_STALE"]);
});

test("the five allowlist kinds are accepted (external, service-to-service, delegated-command, identity, intra-domain); others are input errors", () => {
  assert.deepEqual([...ALLOWLIST_KINDS].sort(), ["delegated-command", "external", "identity", "intra-domain", "service-to-service"]);
  const guard = "on-behalf-of delegation token, one hop, 4000 ms timeout, audited";
  const reads = ["EXT_URL", "IDP_URL", "SIDECAR_URL", "CMD_API_URL"].map((n) => `export const ${n.toLowerCase()} = process.env.${n};`).join("\n");
  const dir = allowTree(
    [
      PEER,
      { env: "EXT_URL", kind: "external", used_by: ["apps/demo-api/src/egress.ts"] },
      { env: "IDP_URL", kind: "identity", used_by: ["apps/demo-api/src/egress.ts"] },
      { env: "SIDECAR_URL", kind: "intra-domain", used_by: ["apps/demo-api/src/egress.ts"] },
      { env: "CMD_API_URL", kind: "delegated-command", guard, used_by: ["apps/demo-api/src/egress.ts"] },
    ],
    { "apps/demo-api/src/egress.ts": `${reads}\n` },
  );
  const r = run("--root", dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /5 HTTP \*_URL env reads allowlisted with matching used_by \(5 entries\)/);
  const bad = allowTree([PEER, { env: "X_URL", kind: "peer-to-peer", used_by: ["apps/demo-api/src/index.ts"] }]);
  const rb = run("--root", bad);
  assert.equal(rb.status, 2);
  assert.match(rb.stderr, /needs env and kind external\|service-to-service\|delegated-command\|identity\|intra-domain/);
});

test("delegated-command guard: an entry without a guard (or a token-length one) is refused; used_by still binds it", () => {
  for (const guard of [undefined, "", "short"]) {
    const dir = allowTree([PEER, { env: "CMD_API_URL", kind: "delegated-command", ...(guard === undefined ? {} : { guard }), used_by: ["apps/demo-api/src/index.ts"] }]);
    const r = run("--root", dir);
    assert.equal(r.status, 2, String(guard));
    assert.match(r.stderr, /delegated-command entry CMD_API_URL needs a guard/);
  }
  const guarded = { env: "CMD_API_URL", kind: "delegated-command", guard: "on-behalf-of token, one hop, timeout", used_by: ["apps/demo-api/src/config.ts"] };
  const dir = allowTree([PEER, guarded], {
    "apps/demo-api/src/config.ts": 'declare function optUrl(e: unknown, n: string, k: string): object; export const c = optUrl(process.env, "CMD_API_URL", "cmd");\n',
    "apps/demo-api/src/signoff.ts": "export const direct = process.env.CMD_API_URL;\n",
  });
  assert.deepEqual(problems(dir), [["UNLISTED_HTTP_ENV", "apps/demo-api/src/signoff.ts:1"]]);
});

test("used_by is required: an entry without a non-empty used_by[] of strings is an input error", () => {
  for (const used_by of [undefined, [], [""], "apps/demo-api/src/index.ts"]) {
    const dir = allowTree([{ env: "PEER_API_URL", kind: "external", ...(used_by === undefined ? {} : { used_by }) }]);
    const r = run("--root", dir);
    assert.equal(r.status, 2, JSON.stringify(used_by));
    assert.match(r.stderr, /entry PEER_API_URL needs used_by\[\]/);
  }
});

test("repo allowlist (amendment 1.3.0): no service-to-service entry left; in-platform entries are guarded delegated-command, identity or intra-domain", () => {
  const al = JSON.parse(readFileSync(join(REPO, ALLOWLIST_PATH), "utf8"));
  assert.deepEqual(al.entries.filter((e) => e.kind === "service-to-service"), []);
  for (const e of al.entries.filter((x) => x.kind === "delegated-command")) assert.ok(typeof e.guard === "string" && e.guard.length >= 10, e.env);
  assert.deepEqual(al.entries.filter((e) => e.kind === "delegated-command").map((e) => e.env).sort(), ["DOPAMS_API_URL", "FORENSIC_API_URL", "SOCIAL_MEDIA_API_URL"]);
});

test("repo: the checker's *_URL reads are exactly the allowlist's used_by (kavach config helpers included)", () => {
  const { problems: p, stats } = checkTree(REPO);
  assert.deepEqual(p, []);
  const al = JSON.parse(readFileSync(join(REPO, ALLOWLIST_PATH), "utf8"));
  const cfg = scanText(readFileSync(join(REPO, "apps/kavach-api/src/config.ts"), "utf8")).envs.map((e) => e.name).sort();
  assert.deepEqual(cfg, ["DOPAMS_API_URL", "FORENSIC_API_URL", "PLATFORM_API_URL", "SOCIAL_MEDIA_API_URL"]);
  const worker = scanText(readFileSync(join(REPO, "apps/kavach-api/src/worker.ts"), "utf8")).envs.map((e) => e.name);
  assert.deepEqual(worker, ["CCTNS_SIM_BASE_URL"]);
  assert.ok(stats.envRefs >= al.entries.length);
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
