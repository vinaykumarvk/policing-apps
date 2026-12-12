// scripts/vendor-conformance-kit.mjs (kit contract §5): file set, SHA256SUMS, determinism, repair of a tampered copy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { KIT_DIR, kitFiles, vendor } from "../vendor-conformance-kit.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor-conformance-kit.mjs");

function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p).split(sep).join("/")] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

const scratch = () => mkdtempSync(join(tmpdir(), "vendor-kit-"));

test("vendored file set = kit minus test/ and node_modules/, plus SHA256SUMS", () => {
  const repo = scratch();
  vendor(repo);
  const got = Object.keys(tree(join(repo, ".platform-conformance"))).sort();
  const want = [...kitFiles(), "SHA256SUMS"].sort();
  assert.deepEqual(got, want);
  assert.ok(got.includes("run.mjs") && got.includes("package-lock.json") && got.includes("VERSION"));
  assert.ok(got.includes("schemas/platform.event-envelope.v1.json"));
  assert.ok(!got.some((f) => f.startsWith("test/") || f.startsWith("node_modules/")));
});

test("SHA256SUMS lists every other vendored file, sorted, in shasum -a 256 format, and verifies", () => {
  const repo = scratch();
  vendor(repo);
  const dir = join(repo, ".platform-conformance");
  const lines = readFileSync(join(dir, "SHA256SUMS"), "utf8").split("\n");
  assert.equal(lines.pop(), "", "ends with a newline");
  const paths = lines.map((l) => {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(l);
    assert.ok(m, `bad line: ${l}`);
    assert.equal(createHash("sha256").update(readFileSync(join(dir, m[2]))).digest("hex"), m[1], m[2]);
    return m[2];
  });
  assert.deepEqual(paths, [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(paths, Object.keys(tree(dir)).filter((p) => p !== "SHA256SUMS").sort((a, b) => (a < b ? -1 : 1)));
  const shasum = spawnSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: dir, encoding: "utf8" });
  if (!shasum.error) assert.equal(shasum.status, 0, shasum.stdout + shasum.stderr);
});

test("vendoring is deterministic and repairs a tampered or stale copy", () => {
  const a = scratch();
  const b = scratch();
  vendor(a);
  vendor(b);
  assert.deepEqual(tree(join(a, ".platform-conformance")), tree(join(b, ".platform-conformance")));
  appendFileSync(join(b, ".platform-conformance", "run.mjs"), "tamper\n");
  writeFileSync(join(b, ".platform-conformance", "stale.txt"), "old\n");
  mkdirSync(join(b, ".platform-conformance", "test"), { recursive: true });
  writeFileSync(join(b, ".platform-conformance", "test", "x.test.mjs"), "x\n");
  vendor(b);
  assert.deepEqual(tree(join(a, ".platform-conformance")), tree(join(b, ".platform-conformance")));
  assert.ok(!readdirSync(b).some((f) => f.includes("staging")), "no staging directory is left behind");
});

test("the CLI vendors into a directory and refuses a missing argument or directory", () => {
  const repo = scratch();
  const ok = spawnSync(process.execPath, [SCRIPT, repo], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(existsSync(join(repo, ".platform-conformance", "SHA256SUMS")));
  assert.notEqual(spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [SCRIPT, join(repo, "does-not-exist")], { encoding: "utf8" }).status, 0);
});

test("the kit directory exists where the script expects it", () => {
  assert.ok(existsSync(join(KIT_DIR, "run.mjs")));
});
