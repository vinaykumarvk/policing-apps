import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CF_IDS, errorLine, formatCase, parseOnly, Reporter } from "../lib/output.mjs";
import { healthLeaks, staticScan, globToRegExp } from "../lib/checks.mjs";
import { injectedEnv, serviceEnvironment } from "../lib/lifecycle.mjs";
import { redact } from "../lib/util.mjs";

const KIT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CASE_RE = /^(ok|FAIL) (CF-[A-Z-]+) (.+?)(?:: (.*))?$/;

test("case lines and summary follow the contract", () => {
  const r = new Reporter(CF_IDS);
  r.ok("CF-TOKEN", "valid");
  r.fail("CF-TOKEN", "expired", "probe answered 200, expected 401");
  r.record("CF-HEALTH", "ready-200", null);
  r.record("CF-SCOPE", "station", "ids differ");
  const lines = r.lines();
  assert.deepEqual(lines, [
    "ok CF-TOKEN valid",
    "FAIL CF-TOKEN expired: probe answered 200, expected 401",
    "ok CF-HEALTH ready-200",
    "FAIL CF-SCOPE station: ids differ",
    "# summary: 2 ok, 2 FAIL",
  ]);
  for (const l of lines.slice(0, -1)) assert.match(l, CASE_RE);
  assert.equal(r.exitCode(), 2);
  assert.equal(formatCase({ cf: "CF-AUDIT", name: "action-event", ok: true }), "ok CF-AUDIT action-event");
});

test("--only hides unselected checks and the exit code caps at 100", () => {
  const r = new Reporter(["CF-TOKEN"]);
  r.fail("CF-SCOPE", "station", "x");
  for (let i = 0; i < 120; i += 1) r.fail("CF-TOKEN", `c${i}`, "x");
  assert.ok(r.lines().every((l) => !l.includes("CF-SCOPE")));
  assert.equal(r.lines().at(-1), "# summary: 0 ok, 120 FAIL");
  assert.equal(r.exitCode(), 100);
});

test("parseOnly keeps contract order and refuses unknown ids", () => {
  assert.deepEqual(parseOnly(undefined), CF_IDS);
  assert.deepEqual(parseOnly("CF-HEALTH,CF-TOKEN"), ["CF-TOKEN", "CF-HEALTH"]);
  assert.throws(() => parseOnly("CF-TOKEN,CF-NOPE"), /CF-NOPE/);
});

test("reasons and error lines never carry tokens or database credentials", () => {
  const tok = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlc2lnbmF0dXJl";
  const s = redact(`got ${tok} from postgres://user:hunter2@db:5432/x and secret-value-1\nline2`, ["secret-value-1"]);
  assert.ok(!s.includes("eyJ"));
  assert.ok(!s.includes("hunter2"));
  assert.ok(!s.includes("secret-value-1"));
  assert.ok(!s.includes("\n"));
  const r = new Reporter(CF_IDS, ["topsecretvalue"]);
  r.fail("CF-HEALTH", "health-no-secrets", "saw topsecretvalue: and postgres://a:b@h/d");
  assert.ok(!r.lines()[0].includes("topsecretvalue"));
  assert.ok(!/postgres:\/\/[^ ]*:[^ @]+@/.test(r.lines()[0]));
  assert.match(errorLine("start failed: postgres://u:p@h/db", []), /^# error: start failed: postgres:\/\/<redacted>@h\/db$/);
  assert.equal(r.lines()[0].split(": ").length >= 2, true);
});

test("health leak detection: env values (>= 8 chars) and secret-looking keys at any depth", () => {
  const env = { DATABASE_URL: "postgres://x@h/db", SHORT: "abc" };
  assert.equal(healthLeaks('{"status":"ok"}', { status: "ok" }, env), null);
  assert.match(healthLeaks('{"db":"postgres://x@h/db"}', { db: "postgres://x@h/db" }, env), /DATABASE_URL/);
  assert.match(healthLeaks("", { status: "ok", deps: [{ pubsub_enabled: true }] }, env), /deps\[0\]\.pubsub_enabled/);
  assert.match(healthLeaks("", { config: { database_url: "" } }, env), /config\.database_url/);
  assert.equal(healthLeaks("abc", { version: "1" }, env), null);
});

test("static scan finds foreign <PREFIX>DATABASE_URL only, honouring skips and excludes", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-scan-"));
  const owners = { DOPAMS_: "dopams", FORENSIC_: "forensic", KAVACH_: "kavach" };
  writeFileSync(join(root, "ok.env"), "DATABASE_URL=\nIQW_DATABASE_URL=\nMY_DOPAMS_DATABASE_URL=x\n");
  assert.deepEqual(staticScan(root, [], owners, "dopams"), []);
  writeFileSync(join(root, "legacy.env"), "DATABASE_URL=\nDOPAMS_DATABASE_URL=postgres://legacy/dopams\n");
  const hits = staticScan(root, [], owners, "iqw");
  assert.deepEqual(hits, [{ file: "legacy.env", line: 2, name: "DOPAMS_DATABASE_URL", owner: "dopams" }]);
  assert.deepEqual(staticScan(root, [], owners, "dopams"), [], "own prefix is allowed");
  assert.deepEqual(staticScan(root, ["*.env"], owners, "iqw"), []);
  assert.ok(globToRegExp("docs/**").test("docs/a/b.md"));
  assert.ok(globToRegExp("**/fixtures/**").test("a/fixtures/x.sql"));
  assert.ok(!globToRegExp("*.md").test("a/b.md"));
});

test("service environment: injected names, own database url, kit *DATABASE_URL removed", () => {
  const m = { audience: "iqw", database: { url_env: "DATABASE_URL" }, start: { env: { DATABASE_URL: "postgres://svc", NODE_ENV: "test" } } };
  const vars = { KIT_JWKS_URL: "http://kit:1/jwks.json", KIT_OTLP_ENDPOINT: "http://kit:2", KIT_PUBSUB_HOST: "kit:3" };
  const inj = injectedEnv(m, vars, "proj", true);
  assert.equal(inj.PLATFORM_TOKEN_JWKS_URL, "http://kit:1/jwks.json");
  assert.equal(inj.PLATFORM_TOKEN_ISSUER, "platform-api");
  assert.equal(inj.PLATFORM_TOKEN_AUDIENCE, "iqw");
  assert.equal(inj.PUBSUB_EMULATOR_HOST, "kit:3");
  assert.equal(inj.PUBSUB_PROJECT_ID, "proj");
  assert.equal(inj.EVENT_TRANSPORT, "pubsub");
  assert.equal(inj.OTEL_EXPORTER_OTLP_ENDPOINT, "http://kit:2");
  assert.equal(inj.OTEL_TRACES_EXPORTER, "otlp");
  assert.equal(inj.OTEL_BSP_SCHEDULE_DELAY, "200");
  assert.equal(inj.DATABASE_URL, "postgres://svc");
  const env = serviceEnvironment({ PATH: "/bin", DATABASE_URL: "postgres://kit-own", DOPAMS_DATABASE_URL: "x" }, vars, inj);
  assert.equal(env.DATABASE_URL, "postgres://svc");
  assert.equal(env.DOPAMS_DATABASE_URL, undefined);
  assert.equal(env.PATH, "/bin");
});

test("run.mjs: a manifest error prints only # lines, ends with # error and exits 101", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-man-"));
  writeFileSync(join(dir, "m.yaml"), "kit_manifest: 1\nservice: iqw\naudience: iqw\ntenant: ap\nkit_host: 127.0.0.1\nbase_url: http://127.0.0.1:${NOT_DEFINED_ANYWHERE}\n");
  const r = spawnSync(process.execPath, [join(KIT, "run.mjs"), "--manifest", join(dir, "m.yaml")], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, 101);
  const lines = r.stdout.trim().split("\n");
  assert.ok(lines.every((l) => l.startsWith("#")));
  assert.match(lines.at(-1), /^# error: .*NOT_DEFINED_ANYWHERE/);
  const bad = spawnSync(process.execPath, [join(KIT, "run.mjs"), "--manifest", join(dir, "m.yaml"), "--only", "CF-BOGUS"], { encoding: "utf8" });
  assert.equal(bad.status, 101);
  assert.match(bad.stdout, /^# error: .*CF-BOGUS/m);
});
