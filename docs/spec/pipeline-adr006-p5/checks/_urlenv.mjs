#!/usr/bin/env node
// Oracle-owned, independent scan for D-P4-5: every *_URL environment read in apps|packages|domains/**/src (outside
// tests and build output) must be an http-allowlist entry whose used_by names the file (or a directory prefix ending
// in "/"). *DATABASE_URL, *JWKS_URL, *REDIS_URL, VITE_* and PLATFORM_LOGIN_URL are not HTTP egress and are excluded. Also checks the allowlist has no
// service-to-service entry left and that every in-platform write entry is a guarded delegated-command.
//   node _urlenv.mjs [--list]
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const AL = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/api-integrations/src/platform-catalogue/http-allowlist.json"), "utf8"));
const SKIP_DIR = new Set(["node_modules", "dist", "build", "__tests__", "__mocks__", "fixtures", "coverage"]);
const NAME = "([A-Z][A-Z0-9_]*_URL)";
const PATTERNS = [
  new RegExp(`process\\.env\\.${NAME}\\b`, "g"),
  new RegExp(`process\\.env\\[\\s*["'\`]${NAME}["'\`]\\s*\\]`, "g"),
  new RegExp(`\\benv\\.${NAME}\\b`, "g"),
  new RegExp(`\\benv\\[\\s*["'\`]${NAME}["'\`]\\s*\\]`, "g"),
  new RegExp(`\\b(?:optUrl|reqUrl|needUrl|optional|required|need|opt|req|getEnv|envUrl)\\s*\\(\\s*(?:[A-Za-z_$][\\w$.]*\\s*,\\s*)?["'\`]${NAME}["'\`]`, "g"),
  new RegExp(`os\\.(?:environ\\.get|getenv)\\(\\s*["']${NAME}["']`, "g"),
  new RegExp(`os\\.environ\\[\\s*["']${NAME}["']\\s*\\]`, "g"),
];
const DESTRUCT = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:process\.)?env\b/g;
// Not HTTP egress: database / Redis connections, JWKS (verification keys), browser build variables, the login redirect.
const excluded = (n) => /DATABASE_URL$/.test(n) || /JWKS_URL$/.test(n) || /REDIS_URL$/.test(n) || /^VITE_/.test(n) || n === "PLATFORM_LOGIN_URL";

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) yield* walk(path.join(dir, e.name)); }
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|py)$/.test(e.name) && !/\.(test|spec)\.[a-z]+$/.test(e.name) && !/\.d\.ts$/.test(e.name)) yield path.join(dir, e.name);
  }
}
function srcDirs() {
  const out = [];
  for (const top of ["apps", "packages", "domains", "services"]) {
    const t = path.join(ROOT, top); if (!fs.existsSync(t)) continue;
    const visit = (d, depth) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (!e.isDirectory() || SKIP_DIR.has(e.name)) continue;
        const p = path.join(d, e.name);
        if (e.name === "src" || (top === "services" && depth === 1 && fs.existsSync(p) && e.name !== "tests")) out.push(p);
        else if (depth < 3) visit(p, depth + 1);
      }
    };
    visit(t, 0);
  }
  return out;
}

const reads = new Map(); // env -> Set(file)
for (const d of srcDirs()) for (const f of walk(d)) {
  const rel = path.relative(ROOT, f);
  const src = fs.readFileSync(f, "utf8");
  const add = (n) => { if (!excluded(n)) { if (!reads.has(n)) reads.set(n, new Set()); reads.get(n).add(rel); } };
  for (const re of PATTERNS) for (const m of src.matchAll(re)) add(m[1]);
  for (const m of src.matchAll(DESTRUCT)) for (const part of m[1].split(",")) { const n = part.trim().split(/[:=\s]/)[0]; if (/^[A-Z][A-Z0-9_]*_URL$/.test(n)) add(n); }
}

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const byEnv = new Map(AL.entries.map((e) => [e.env, e]));
const covers = (usedBy, file) => (usedBy ?? []).some((u) => (u.endsWith("/") ? file.startsWith(u) : file === u));
if (process.argv.includes("--list")) for (const [n, fs_] of [...reads].sort()) console.log(`${n}\t${[...fs_].sort().join(" ")}`);
for (const [n, files] of [...reads].sort()) {
  const e = byEnv.get(n);
  for (const f of [...files].sort()) {
    if (!e) red(`unregistered URL env read: ${n} in ${f}`);
    else if (!covers(e.used_by, f)) red(`${n} read in ${f}, not in its allowlist used_by`);
  }
}
if (!fail) ok(`every *_URL env read is registered with a matching used_by (${reads.size} names)`);
for (const e of AL.entries) {
  for (const u of e.used_by ?? []) {
    const hit = [...(reads.get(e.env) ?? [])].some((f) => (u.endsWith("/") ? f.startsWith(u) : f === u));
    if (!hit) red(`allowlist ${e.env}: used_by ${u} no longer reads it (stale)`);
  }
}
const s2s = AL.entries.filter((e) => e.kind === "service-to-service");
s2s.length === 0 ? ok("no service-to-service allowlist entry left") : red(`service-to-service entries remain: ${s2s.map((e) => e.env).join(",")}`);
const dc = AL.entries.filter((e) => e.kind === "delegated-command");
dc.every((e) => typeof e.guard === "string" && e.guard.length >= 10) ? ok(`delegated-command entries carry a guard (${dc.map((e) => e.env).join(",")})`) : red("delegated-command entry without guard");
process.exit(fail);
