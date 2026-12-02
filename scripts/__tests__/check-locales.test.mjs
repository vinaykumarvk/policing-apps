// FR-016 script tests (docs/spec/ap-kavach/lld/FR-016-tests.md TC-001..TC-014; AT-FR016-03/04/05).
// Run: node --test scripts/__tests__/check-locales.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOCALES = join(REPO, "scripts", "__fixtures__", "locales");
const USAGE = join(REPO, "scripts", "__fixtures__", "i18n-usage");

function run(script, root) {
  const args = [join(REPO, "scripts", script)];
  if (root) args.push("--root", root);
  const r = spawnSync(process.execPath, args, { cwd: REPO, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const locales = (root) => run("check-locales.mjs", root);
const usage = (root) => run("check-i18n-usage.mjs", root);

// ---------- check-locales.mjs ----------
test("TC-001 parity pass on the ok fixture", () => {
  const r = locales(join(LOCALES, "ok"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /apps\/demo\/src\/locales \| te \| 2 \| 0 \| 0/);
});

test("TC-002 / AT-FR016-04 missing key fails, naming file and key (negative fixture)", () => {
  const r = locales(join(LOCALES, "missing"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /te\.ts: missing key a\.b/);
});

test("TC-003 empty value counts as missing", () => {
  const r = locales(join(LOCALES, "empty"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /te\.ts: missing key a\.b/);
});

test("TC-004 extra key only warns", () => {
  const r = locales(join(LOCALES, "extra"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warning: .*te\.ts: extra key a\.extra/);
});

test("TC-005 directory without en.ts fails", () => {
  const r = locales(join(LOCALES, "noen"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no en\.ts/);
});

test("TC-006 non-object default export fails", () => {
  const r = locales(join(LOCALES, "badexport"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /te\.ts: default export must be Record<string,string>/);
});

test("TC-007 / AT-FR016-04 repository passes", () => {
  const r = locales();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 errors/);
});

test("TC-009 single-quoted, escaped and next-line values are parsed (transpile path)", () => {
  const ok = locales(join(LOCALES, "multiline"));
  assert.equal(ok.code, 0, ok.out);
  const bad = locales(join(LOCALES, "multiline-missing"));
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /te\.ts: missing key long\.value/);
  assert.doesNotMatch(bad.out, /missing key k\b/);
});

// TC-008 / AT-FR016-05: removing one key from each app's non-en locale fails the check, naming that file.
// kavach-ui te is added by P09; it is included automatically once apps/kavach-ui/src/locales exists.
const TC008_TARGETS = [
  "apps/kavach-ui/src/locales/te.ts",
  "apps/platform-web/src/locales/te.ts",
  "apps/dopams-ui/src/locales/hi.ts",
  "apps/forensic-ui/src/locales/pa.ts",
  "apps/social-media-ui/src/locales/te.ts",
  "apps/citizen/src/locales/hi.ts",
];

test("TC-008 / AT-FR016-05 every app's locale files are covered", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "tc008-"));
  try {
    // Throwaway copy of every locale directory of the repo tree.
    for (const app of readdirSync(join(REPO, "apps"))) {
      const dir = join(REPO, "apps", app, "src", "locales");
      if (existsSync(dir)) cpSync(dir, join(tmp, "apps", app, "src", "locales"), { recursive: true });
    }
    const baseline = locales(tmp);
    assert.equal(baseline.code, 0, baseline.out);

    const present = TC008_TARGETS.filter((rel) => existsSync(join(tmp, rel)));
    assert.ok(present.length >= 5, `expected the five pre-P09 targets, found ${present.join(", ")}`);
    for (const rel of present) {
      await t.test(`removing a key from ${rel} fails`, () => {
        const file = join(tmp, rel);
        const original = readFileSync(file, "utf8");
        const lines = original.split("\n");
        const idx = lines.findIndex((l) => /^\s*["'][^"']+["']\s*:/.test(l));
        assert.ok(idx >= 0, `no key line found in ${rel}`);
        const key = lines[idx].match(/^\s*["']([^"']+)["']/)[1];
        lines.splice(idx, 1);
        writeFileSync(file, lines.join("\n"));
        try {
          const r = locales(tmp);
          assert.equal(r.code, 1, r.out);
          assert.ok(r.out.includes(`${rel}: missing key ${key}`), r.out);
        } finally {
          writeFileSync(file, original);
        }
      });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- check-i18n-usage.mjs ----------
test("check-i18n-usage clean fixture passes", () => {
  const r = usage(join(USAGE, "clean"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 findings/);
});

test("TC-010 / AT-FR016-03 JSX text literal flagged", () => {
  const r = usage(join(USAGE, "literal"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Demo\.tsx:7: JSX text "Postings"/);
});

test("TC-011 attribute literal flagged", () => {
  const r = usage(join(USAGE, "attr"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Demo\.tsx:8: string literal in aria-label="Close"/);
});

test("TC-012 unknown key flagged", () => {
  const r = usage(join(USAGE, "unknown-key"));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unknown key posting\.nope/);
});

test("TC-013 i18n-ignore marker allows a literal", () => {
  const r = usage(join(USAGE, "ignored"));
  assert.equal(r.code, 0, r.out);
});

test("TC-014 repository usage check passes", () => {
  const r = usage();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 findings/);
});

// ---------- fonts (FR-016 D-10, UX Q-010) ----------
test("TC-025 Noto Sans Telugu follows Manrope in --font-sans of every design-system copy", () => {
  const copies = [
    "apps/citizen/src/design-system.css",
    "apps/officer/src/design-system.css",
    "apps/dopams-ui/src/design-system.css",
    "apps/forensic-ui/src/design-system.css",
    "apps/social-media-ui/src/design-system.css",
    "apps/platform-web/src/styles.css",
    "apps/kavach-ui/src/design-system.css", // added by P09; checked once it exists
  ].filter((rel) => existsSync(join(REPO, rel)));
  assert.ok(copies.length >= 6, copies.join(", "));
  for (const rel of copies) {
    const css = readFileSync(join(REPO, rel), "utf8");
    const token = css.match(/--font-sans:\s*([^;]+);/);
    assert.ok(token, `${rel}: no --font-sans`);
    assert.match(token[1], /^"Manrope",\s*"Noto Sans Telugu",/, `${rel}: ${token[1]}`);
  }
});
