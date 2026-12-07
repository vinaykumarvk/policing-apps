// FR-015 WP-7 / WP-8 checker tests (lld/FR-015-tests.md TC-081 port-checker negatives, TC-086 TimescaleDB checker
// negative — since AM-CLOUDSQL-NOTSDB (2026-12-08) scripts/check-no-timescale.mjs forbids ANY TimescaleDB use; plus the
// positive cases on the committed bundle / local proxy configs).
// Run: node --test scripts/__tests__/check-published-ports.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCompose, checkProxyConf, normalisePort } from "../check-published-ports.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const T = mkdtempSync(join(tmpdir(), "ports-"));
const DEMO_CONF = readFileSync(join(REPO, "deploy/kavach-demo/nginx/kavach.conf"), "utf8");
const LOCAL_CONF = readFileSync(join(REPO, "deploy/nginx/policing-platform.local.conf"), "utf8");
const proxy = { ports: [{ target: 443, published: "443", protocol: "tcp" }, { target: 80, published: "80", protocol: "tcp" }] };

function run(args, input) {
  return spawnSync(process.execPath, [join(REPO, "scripts/check-published-ports.mjs"), ...args], { input, encoding: "utf8" });
}

test("demo bundle rules: only kavach-proxy with exactly 443 + 80", () => {
  assert.deepEqual(checkCompose({ services: { "kavach-proxy": proxy, "kavach-api": {} } }, { local: false }), []);
  assert.deepEqual(checkProxyConf(DEMO_CONF, { local: false }), []);
});

test("TC-081: a fixture publishing postgres 5432 fails naming postgres:5432 (exit 1)", () => {
  const cfg = { services: { "kavach-proxy": proxy, postgres: { ports: [{ target: 5432, published: "5432" }] } } };
  const r = run(["--no-proxy-conf"], JSON.stringify(cfg));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /postgres:5432->5432 publishes a host port/);
});

test("TC-081: a proxy port-80 block with proxy_pass fails naming the block (exit 1)", () => {
  const bad = DEMO_CONF.replace("location / { return 308 https://$host$request_uri; }", "location / { proxy_pass http://kavach-ui:8080; }");
  const f = join(T, "bad.conf");
  writeFileSync(f, bad);
  const r = run(["--proxy-conf", f], JSON.stringify({ services: { "kavach-proxy": proxy } }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /listen 80 .*(must only 'return 308|serves content)/);
});

test("proxy publishing an extra port, a different host port, or missing 80 fails", () => {
  const extra = { services: { "kavach-proxy": { ports: [...proxy.ports, { target: 8080, published: "8080" }] } } };
  assert.match(checkCompose(extra, { local: false }).join("\n"), /8080 is not one of 443\/80/);
  const moved = { services: { "kavach-proxy": { ports: [{ target: 443, published: "8443" }, { target: 80, published: "80" }] } } };
  assert.match(checkCompose(moved, { local: false }).join("\n"), /must be published on host port 443/);
  const only443 = { services: { "kavach-proxy": { ports: [{ target: 443, published: "443" }] } } };
  assert.match(checkCompose(only443, { local: false }).join("\n"), /container port 80 not published/);
});

test("TLS rules: ssl_protocols must be exactly TLSv1.3; a missing ssl_protocols fails (nginx default allows 1.2)", () => {
  assert.match(checkProxyConf(DEMO_CONF.replace("ssl_protocols TLSv1.3;", "ssl_protocols TLSv1.2 TLSv1.3;"), { local: false }).join(), /TLSv1.3 only/);
  assert.match(checkProxyConf(DEMO_CONF.replace("ssl_protocols TLSv1.3;", ""), { local: false }).join(), /no ssl_protocols/);
});

test("TC-084: local profile — only platform-proxy publishes 8443 + 8080-mapped; local proxy config passes", () => {
  const local = { services: { "platform-proxy": { ports: [{ target: 8443, published: "8443" }, { target: 8080, published: "8088" }] }, "dopams-api": {} } };
  assert.deepEqual(checkCompose(local, { local: true }), []);
  assert.deepEqual(checkProxyConf(LOCAL_CONF, { local: true }), []);
  const dev = { services: { ...local.services, "dopams-api": { ports: ["3011:8080"] } } };
  assert.match(checkCompose(dev, { local: true }).join(), /dopams-api:3011->8080/);
});

test("short-form port strings normalise", () => {
  assert.deepEqual(normalisePort("127.0.0.1:5432:5432/tcp"), { target: 5432, published: "5432", host_ip: "127.0.0.1" });
  assert.deepEqual(normalisePort("443:443"), { target: 443, published: "443", host_ip: "" });
});

test("non-JSON stdin → exit 2", () => {
  assert.equal(run(["--no-proxy-conf"], "not json").status, 2);
});

test("TC-086 (AM-CLOUDSQL-NOTSDB): check-no-timescale flags any TimescaleDB use with file:line (exit 1); stock SQL, comments and allow-marked lines pass", () => {
  const checker = join(REPO, "scripts/check-no-timescale.mjs");
  const run1 = (f) => spawnSync(process.execPath, [checker, f], { encoding: "utf8" });
  const bad = join(T, "bad.sql");
  writeFileSync(bad, "SELECT 1;\nSELECT add_compression_policy('analytics.fir_event', INTERVAL '7 days');\n");
  const r = run1(bad);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bad\.sql:2: TimescaleDB feature/);
  const good = join(T, "good.sql");
  writeFileSync(good, [
    "-- weekly buckets formerly from TimescaleDB time_bucket('7 days', ts) — prose in a comment is not scanned",
    "SELECT date_bin('7 days', registered_at_utc, TIMESTAMPTZ '2000-01-03 00:00:00+00') FROM analytics.fir_event;",
    "CREATE INDEX ix_t ON analytics.fir_event (registered_at_utc DESC);",
    "SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'; -- check-no-timescale: allow",
  ].join("\n"));
  assert.equal(run1(good).status, 0);
  for (const s of [
    "CREATE EXTENSION IF NOT EXISTS timescaledb;",
    "SELECT create_hypertable('analytics.fir_event', 'registered_at_utc', if_not_exists => TRUE);",
    "SELECT time_bucket('7 days', registered_at_utc) FROM analytics.fir_event;",
    "SELECT time_bucket_gapfill('1 day', t) FROM x;",
    "CREATE MATERIALIZED VIEW x WITH (timescaledb.continuous) AS SELECT 1;",
    "SELECT add_retention_policy('t', INTERVAL '1 day');",
    "SELECT add_job('f', '1h');",
    "ALTER SYSTEM SET timescaledb.license = 'apache';",
    "SELECT compress_chunk(c) FROM show_chunks('t') c;",
    "SELECT * FROM timescaledb_information.hypertables;",
    "CMD [\"postgres\", \"-c\", \"shared_preload_libraries=timescaledb\"]",
  ]) {
    const f = join(T, "x.sql");
    writeFileSync(f, s);
    assert.equal(run1(f).status, 1, s);
  }
});

test("check-no-timescale: the repository default scan set is clean (exit 0)", () => {
  const r = spawnSync(process.execPath, [join(REPO, "scripts/check-no-timescale.mjs")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});
