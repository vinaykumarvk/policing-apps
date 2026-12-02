// FR-015 §2.5 / security review L-8: the domain UIs take the launch token out of the URL fragment in an inline script
// that runs before any bundle script; the UIs' nginx CSP (nginx.conf) must allow exactly that script by hash.
// Run: node --test scripts/__tests__/sso-scrub-csp.test.mjs
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const ROOT = resolve(new URL("../..", import.meta.url).pathname);
const nginx = readFileSync(join(ROOT, "nginx.conf"), "utf8");

for (const app of ["dopams-ui", "forensic-ui", "social-media-ui"]) {
  test(`${app}: inline fragment scrub runs before the bundle and its hash is in the CSP`, () => {
    const html = readFileSync(join(ROOT, "apps", app, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 2, "inline scrub + bundle");
    const [first] = scripts;
    assert.equal(first[1].trim(), "", "first script is a classic inline script");
    assert.match(first[2], /__platformSso/);
    assert.match(first[2], /h\.delete\("sso"\);h\.delete\("dlg"\)/);
    assert.match(first[2], /history\.replaceState/);
    const bundleIndex = scripts.findIndex((s) => /type="module"/.test(s[1]));
    assert.ok(bundleIndex > 0, "bundle script comes after the scrub");
    const digest = createHash("sha256").update(first[2]).digest("base64");
    const policies = [...nginx.matchAll(/script-src ([^;]+);/g)].map((m) => m[1]);
    assert.ok(policies.length > 0);
    for (const p of policies) assert.ok(p.includes(`'sha256-${digest}'`), `nginx.conf script-src lacks sha256-${digest}`);
  });
}
