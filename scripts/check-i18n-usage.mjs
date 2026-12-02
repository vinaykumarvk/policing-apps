#!/usr/bin/env node
// FR-016 AT-FR016-03 — static check for user-visible JSX literals and unknown i18n keys
// (LLD docs/spec/ap-kavach/lld/FR-016.md §7, scope D-9).
//   - JsxText containing a Latin or Telugu letter                          -> violation
//   - aria-label / title / placeholder / alt / label with a string literal -> violation
//   - t("<key>") / i18n.t("<key>") whose key is not in the app's src/locales/en.ts -> violation
// A literal is allowed only on a line ending with `// i18n-ignore`.
// Usage: node scripts/check-i18n-usage.mjs [--root <dir>]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LocaleLoader, isStringRecord, loadTypescript } from "./lib/locale-loader.mjs";

const LETTER = /[A-Za-zఀ-౿]/;
const CHECKED_ATTRS = new Set(["aria-label", "title", "placeholder", "alt", "label"]);
const IGNORE = /\/\/\s*i18n-ignore\s*$/;
const ENTITY = /&(?:[A-Za-z][A-Za-z0-9]*|#\d+|#x[0-9A-Fa-f]+);/g;

/** D-9 scope: whole-app directories and individual domain-UI files. */
const SCOPE_DIRS = ["apps/kavach-ui/src", "apps/platform-web/src"];
const SCOPE_FILES = [
  ...["dopams-ui", "forensic-ui", "social-media-ui"].flatMap((app) => [
    `apps/${app}/src/Login.tsx`,
    `apps/${app}/src/SsoGate.tsx`,
  ]),
  "apps/forensic-ui/src/views/CaseDetail.tsx",
  "apps/forensic-ui/src/components/SignoffDecisionForm.tsx",
];

function parseArgs(argv) {
  const args = { root: resolve(fileURLToPath(new URL("..", import.meta.url))) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root" && argv[i + 1]) args.root = resolve(argv[++i]);
  }
  return args;
}

function walkTsx(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkTsx(p, out);
    else if (name.endsWith(".tsx") && !name.endsWith(".test.tsx")) out.push(p);
  }
}

export function scopeFiles(root) {
  const files = [];
  for (const d of SCOPE_DIRS) {
    const abs = join(root, d);
    if (existsSync(abs)) walkTsx(abs, files);
  }
  for (const f of SCOPE_FILES) {
    const abs = join(root, f);
    if (existsSync(abs)) files.push(abs);
  }
  return [...new Set(files)].sort();
}

/** apps/<app>/src/... -> apps/<app>/src/locales/en.ts */
function enLocaleFor(root, file) {
  const parts = relative(root, file).split(sep);
  const srcIdx = parts.indexOf("src");
  if (srcIdx < 0) return null;
  return join(root, ...parts.slice(0, srcIdx + 1), "locales", "en.ts");
}

export async function checkI18nUsage(root) {
  const ts = loadTypescript(root);
  const loader = new LocaleLoader(ts);
  const violations = [];
  const info = [];
  const enCache = new Map();
  const files = scopeFiles(root);

  async function keysFor(file) {
    const enPath = enLocaleFor(root, file);
    if (!enPath) return null;
    if (!enCache.has(enPath)) {
      if (!existsSync(enPath)) enCache.set(enPath, null);
      else {
        const r = await loader.load(enPath);
        enCache.set(enPath, r.ok && isStringRecord(r.value) ? new Set(Object.keys(r.value)) : null);
      }
    }
    return { enPath, keys: enCache.get(enPath) };
  }

  try {
    for (const file of files) {
      const rel = relative(root, file);
      const text = readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/);
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const locale = await keysFor(file);
      const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line;
      const ignored = (line) => IGNORE.test(lines[line] ?? "");
      const report = (line, reason) => {
        if (!ignored(line)) violations.push(`${rel}:${line + 1}: ${reason}`);
      };

      const visit = (node) => {
        if (node.kind === ts.SyntaxKind.JsxText) {
          const raw = node.getText(sf);
          const trimmed = raw.trim();
          // HTML entities (&larr;, &rsquo;, &#8212;) render as symbols, not words: judge the decoded text.
          const visible = trimmed.replace(ENTITY, "");
          if (trimmed && LETTER.test(visible)) {
            const offset = raw.indexOf(trimmed.charAt(0));
            report(lineOf(node.getStart(sf) + Math.max(0, offset)), `JSX text "${trimmed.slice(0, 40)}"`);
          }
        } else if (ts.isJsxAttribute(node)) {
          const name = node.name.getText(sf);
          if (CHECKED_ATTRS.has(name) && node.initializer) {
            let lit = null;
            if (ts.isStringLiteral(node.initializer)) lit = node.initializer;
            else if (
              ts.isJsxExpression(node.initializer) &&
              node.initializer.expression &&
              (ts.isStringLiteral(node.initializer.expression) ||
                ts.isNoSubstitutionTemplateLiteral(node.initializer.expression))
            ) {
              lit = node.initializer.expression;
            }
            if (lit && LETTER.test(lit.text)) {
              report(lineOf(node.getStart(sf)), `string literal in ${name}="${lit.text.slice(0, 40)}"`);
            }
          }
        } else if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const isT =
            (ts.isIdentifier(callee) && callee.text === "t") ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === "t");
          const arg = node.arguments[0];
          if (isT && arg) {
            if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
              const line = lineOf(arg.getStart(sf));
              if (!locale || !locale.keys) {
                report(line, `no locale file for key ${arg.text} (expected ${locale ? relative(root, locale.enPath) : "src/locales/en.ts"})`);
              } else if (!locale.keys.has(arg.text)) {
                report(line, `unknown key ${arg.text}`);
              }
            } else if (ts.isTemplateExpression(arg)) {
              info.push(`${rel}:${lineOf(arg.getStart(sf)) + 1}: template-literal key skipped`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  } finally {
    loader.dispose();
  }
  return { files, violations, info };
}

async function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const { files, violations, info } = await checkI18nUsage(root);
  for (const i of info) console.log(`info: ${i}`);
  for (const v of violations) console.log(v);
  console.log(`check-i18n-usage: ${files.length} files scanned, ${violations.length} findings`);
  process.exitCode = violations.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
