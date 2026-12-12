import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveManifest } from "../lib/manifest.mjs";
import { substitute, substituteDeep, SubstitutionError } from "../lib/substitute.mjs";

const vars = { KIT_RUN_ID: "0a1b2c3d", KIT_SERVICE_PORT: "41000", SERVICE_IMAGE: "img:tag" };

test("${NAME} is replaced from the variables", () => {
  assert.equal(substitute("http://127.0.0.1:${KIT_SERVICE_PORT}/x", vars), "http://127.0.0.1:41000/x");
  assert.equal(substitute("iqw-${KIT_RUN_ID}-${KIT_RUN_ID}", vars), "iqw-0a1b2c3d-0a1b2c3d");
  assert.equal(substitute("no vars", vars), "no vars");
  assert.equal(substitute("$HOME and $KIT_RUN_ID stay", vars), "$HOME and $KIT_RUN_ID stay");
});

test("$${ is a literal ${", () => {
  assert.equal(substitute("echo $${KIT_RUN_ID}", vars), "echo ${KIT_RUN_ID}");
  assert.equal(substitute("$${x} ${KIT_RUN_ID}", vars), "${x} 0a1b2c3d");
  // Scanned left to right: a lone $ stays, then $${ is the escape.
  assert.equal(substitute("$$${KIT_RUN_ID}", vars), "$${KIT_RUN_ID}");
  assert.equal(substitute("$${KIT_RUN_ID}${KIT_RUN_ID}", vars), "${KIT_RUN_ID}0a1b2c3d");
});

test("an unknown name is an error that names the variable and location, not values", () => {
  assert.throws(() => substitute("${NOPE}", vars, "start.command"), (e) => e instanceof SubstitutionError && /start\.command/.test(e.message) && /NOPE/.test(e.message));
  assert.throws(() => substitute("${unterminated", vars), SubstitutionError);
  assert.throws(() => substitute("${1BAD}", vars), SubstitutionError);
  assert.throws(() => substitute("${}", vars), SubstitutionError);
});

test("deep substitution covers nested strings, leaves keys and non-strings alone", () => {
  const out = substituteDeep({ "${KEY}": "${SERVICE_IMAGE}", n: 3, b: true, list: ["${KIT_RUN_ID}", { x: "${KIT_SERVICE_PORT}" }] }, vars);
  assert.deepEqual(out, { "${KEY}": "img:tag", n: 3, b: true, list: ["0a1b2c3d", { x: "41000" }] });
  assert.throws(() => substituteDeep({ a: [{ b: "${MISSING}" }] }, vars), /manifest\.a\[0\]\.b/);
});

const manifest = () => ({
  kit_manifest: 1,
  service: "iqw",
  audience: "iqw",
  tenant: "ap",
  kit_host: "kit",
  base_url: "http://127.0.0.1:${KIT_SERVICE_PORT}",
  start: { command: "docker run --name iqw-${KIT_RUN_ID} ${SERVICE_IMAGE}", env: { DATABASE_URL: "postgres://u@kit/iqw", PORT: 8080 } },
  database: { url_env: "DATABASE_URL", url: "postgres://u@127.0.0.1/iqw", stop_command: "true", start_command: "true" },
  token: { roles: ["SHO"], nodes: ["ap.d01.s011"] },
  scope: {
    request: { method: "GET", path: "/api/v1/cases" },
    ids: "items[].id",
    cases: ["station", "district", "state", "other"].map((name) => ({ name, roles: ["SP"], nodes: ["ap"], expect_ids: [] })),
  },
  audit: { action: { method: "POST", path: "/a", body: {} }, denied: { method: "POST", path: "/d" } },
  events: { topics: ["audit.event.v1"] },
});

test("resolveManifest substitutes, validates and fills defaults", () => {
  const m = resolveManifest(manifest(), "/repo", vars, new Set(["CF-TOKEN", "CF-AUDIT", "CF-HEALTH"]));
  assert.equal(m.base_url, "http://127.0.0.1:41000");
  assert.equal(m.start.command, "docker run --name iqw-0a1b2c3d img:tag");
  assert.equal(m.start.env.PORT, "8080");
  assert.equal(m.start.timeout_seconds, 120);
  assert.deepEqual(m.api_prefixes, [""]);
  assert.deepEqual(m.admin_roles, ["SHO"]);
  assert.deepEqual(m.probe, m.scope.request);
  assert.equal(m.events.wait_seconds, 30);
  assert.equal(m.static_scan.root, "/repo");
});

test("resolveManifest refuses an unknown variable, a missing scope case and a bad kit_manifest", () => {
  const sel = new Set(["CF-TOKEN"]);
  const a = manifest();
  a.start.command = "${UNKNOWN_THING}";
  assert.throws(() => resolveManifest(a, "/r", vars, sel), /unknown variable \$\{UNKNOWN_THING\}/);
  const b = manifest();
  b.scope.cases = b.scope.cases.filter((c) => c.name !== "other");
  assert.throws(() => resolveManifest(b, "/r", vars, sel), /'other'/);
  const c = manifest();
  c.kit_manifest = 2;
  assert.throws(() => resolveManifest(c, "/r", vars, sel), /kit_manifest/);
  const d = manifest();
  d.events.wait_seconds = 90;
  assert.throws(() => resolveManifest(d, "/r", vars, new Set(["CF-AUDIT"])), /wait_seconds/);
  assert.doesNotThrow(() => resolveManifest(d, "/r", vars, sel), "events are only validated when event checks run");
});
