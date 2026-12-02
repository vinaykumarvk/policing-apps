#!/usr/bin/env node
// FR-016 AC-016-2 / TS-FR016-I18N-01 — locale parity check (LLD docs/spec/ap-kavach/lld/FR-016.md §6, D-7).
// For every apps/*/src/locales and domains/*/*/src/locales directory, every key of en.ts must exist in every
// sibling locale file with a non-empty string value. Extra keys are warnings. Exit 1 on any error.
// Usage: node scripts/check-locales.mjs [--root <dir>]
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LocaleLoader, isStringRecord, loadTypescript } from "./lib/locale-loader.mjs";

function parseArgs(argv) {
  const args = { root: resolve(fileURLToPath(new URL("..", import.meta.url))) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) args.root = resolve(argv[++i]);
  }
  return args;
}

function subdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => join(dir, name))
    .filter((p) => statSync(p).isDirectory());
}

export function findLocaleDirs(root) {
  const dirs = [];
  for (const app of subdirs(join(root, "apps"))) dirs.push(join(app, "src", "locales"));
  for (const group of subdirs(join(root, "domains"))) {
    for (const pkg of subdirs(group)) dirs.push(join(pkg, "src", "locales"));
  }
  return dirs.filter((d) => existsSync(d) && statSync(d).isDirectory()).sort();
}

export async function checkLocales(root) {
  const ts = loadTypescript(root);
  const loader = new LocaleLoader(ts);
  const errors = [];
  const warnings = [];
  const rows = [];
  try {
    for (const dir of findLocaleDirs(root)) {
      const rel = relative(root, dir) || ".";
      const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort();
      if (!files.includes("en.ts")) {
        errors.push(`${rel}: no en.ts`);
        continue;
      }
      const loaded = {};
      for (const file of files) {
        const result = await loader.load(join(dir, file));
        if (!result.ok || !isStringRecord(result.value)) {
          errors.push(`${rel}/${file}: default export must be Record<string,string>`);
          continue;
        }
        loaded[file] = result.value;
      }
      const en = loaded["en.ts"];
      if (!en) continue;
      rows.push({ dir: rel, locale: "en", keys: Object.keys(en).length, missing: 0, extra: 0 });
      for (const file of files) {
        if (file === "en.ts" || !loaded[file]) continue;
        const other = loaded[file];
        let missing = 0;
        let extra = 0;
        for (const key of Object.keys(en)) {
          const value = other[key];
          if (typeof value !== "string" || value.trim() === "") {
            errors.push(`${rel}/${file}: missing key ${key}`);
            missing++;
          }
        }
        for (const key of Object.keys(other)) {
          if (!(key in en)) {
            warnings.push(`${rel}/${file}: extra key ${key}`);
            extra++;
          }
        }
        rows.push({ dir: rel, locale: file.replace(/\.ts$/, ""), keys: Object.keys(other).length, missing, extra });
      }
    }
  } finally {
    loader.dispose();
  }
  return { errors, warnings, rows };
}

async function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const { errors, warnings, rows } = await checkLocales(root);
  console.log("dir | locale | keys | missing | extra");
  for (const r of rows) console.log(`${r.dir} | ${r.locale} | ${r.keys} | ${r.missing} | ${r.extra}`);
  for (const w of warnings) console.log(`warning: ${w}`);
  for (const e of errors) console.log(`error: ${e}`);
  console.log(`check-locales: ${rows.length} locale files, ${errors.length} errors, ${warnings.length} warnings`);
  process.exitCode = errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
