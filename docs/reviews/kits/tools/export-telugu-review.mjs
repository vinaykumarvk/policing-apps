#!/usr/bin/env node
// Kit 3 helper (docs/reviews/kits/kit-3-telugu-native-review.md): export every English/Telugu UI string pair into a
// CSV the Telugu reviewer can open in a spreadsheet. Read-only: it reads the locale files and writes one CSV per app.
//
//   node docs/reviews/kits/tools/export-telugu-review.mjs [--out <dir>] [--app <name>]
//
// Default --out: docs/reviews/kits/out/ (create it; do not commit the raw exports, commit only the filled review).
// Apps: kavach-ui, platform-web, dopams-ui, forensic-ui, social-media-ui (apps/<app>/src/locales/{en,te}.ts).
// Columns: app, key, english, telugu, flag, verdict (OK / CHANGE / QUERY - reviewer fills), corrected_telugu, comment.
// flag: SAME_AS_EN when the Telugu value equals the English value (probably untranslated), MISSING_TE when the key has
// no Telugu value, PLACEHOLDER when the value has {{...}} variables (keep them exactly), otherwise empty.
// Uses the same TypeScript locale loader as scripts/check-locales.mjs, so multi-line and quoted values read correctly.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LocaleLoader, loadTypescript } from "../../../../scripts/lib/locale-loader.mjs";

const ROOT = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const APPS = ["kavach-ui", "platform-web", "dopams-ui", "forensic-ui", "social-media-ui"];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const outDir = resolve(arg("--out") ?? join(ROOT, "docs/reviews/kits/out"));
const only = arg("--app");
const csvCell = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;

const loader = new LocaleLoader(loadTypescript(ROOT));
try {
  mkdirSync(outDir, { recursive: true });
  for (const app of APPS.filter((a) => !only || a === only)) {
    const en = await loader.load(join(ROOT, "apps", app, "src/locales/en.ts"));
    const te = await loader.load(join(ROOT, "apps", app, "src/locales/te.ts"));
    if (!en.ok || !te.ok) {
      console.error(`[export-telugu-review] ${app}: cannot read locale files (${en.error ?? te.error})`);
      process.exitCode = 1;
      continue;
    }
    const rows = [["app", "key", "english", "telugu", "flag", "verdict", "corrected_telugu", "comment"]];
    let same = 0;
    for (const [key, english] of Object.entries(en.value)) {
      const telugu = te.value[key];
      let flag = "";
      if (telugu === undefined || telugu === "") flag = "MISSING_TE";
      else if (telugu.trim() === english.trim()) { flag = "SAME_AS_EN"; same++; }
      else if (/\{\{[^}]+\}\}/.test(english)) flag = "PLACEHOLDER";
      rows.push([app, key, english, telugu ?? "", flag, "", "", ""]);
    }
    const file = join(outDir, `telugu-review-${app}.csv`);
    // UTF-8 BOM so spreadsheet programs open Telugu text correctly
    writeFileSync(file, "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n");
    console.log(`[export-telugu-review] ${app}: ${rows.length - 1} strings (${same} same as English) -> ${file}`);
  }
} finally {
  loader.dispose();
}
