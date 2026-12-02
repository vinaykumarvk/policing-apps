// Shared locale-file loader for scripts/check-locales.mjs and scripts/check-i18n-usage.mjs
// (FR-016 LLD §6 step 3, D-8): locale files are transpiled with typescript.transpileModule and
// imported, so any valid TS object literal (multi-line values, single quotes) is read correctly.
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function loadTypescript(root) {
  const req = createRequire(join(root, "package.json"));
  try {
    return req("typescript");
  } catch {
    // Fixture roots (scripts/__fixtures__/...) have no node_modules; fall back to the repo's copy.
    return createRequire(import.meta.url)("typescript");
  }
}

export class LocaleLoader {
  constructor(ts) {
    this.ts = ts;
    this.dir = mkdtempSync(join(tmpdir(), `check-locales-${process.pid}-`));
    this.n = 0;
  }

  /** Returns { ok: true, value } with the default export, or { ok: false, error }. */
  async load(file) {
    const source = readFileSync(file, "utf8");
    const out = this.ts.transpileModule(source, {
      compilerOptions: { module: this.ts.ModuleKind.ESNext, target: this.ts.ScriptTarget.ES2022 },
      fileName: file,
    });
    const target = join(this.dir, `${this.n++}.mjs`);
    writeFileSync(target, out.outputText);
    try {
      const mod = await import(pathToFileURL(target).href);
      return { ok: true, value: mod.default };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function isStringRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === "string");
}
