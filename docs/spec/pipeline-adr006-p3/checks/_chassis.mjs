#!/usr/bin/env node
// Static chassis assertions for ADR-006 Phase 3 (run by the driver, outside the model).
//   node _chassis.mjs <mode> [args]
// modes:
//   copies <cat,...>   no copy of the chassis files of these categories (logger, redact, auth, migrate, signoff) in apps/*-api
//   shims              no module in apps/*-api/src re-exports the api-core logger / redact functions
//   auth               step-up helpers and per-app auth wiring live in api-core only
//   health             the domain apps register no /health or /ready route of their own
//   migrate            no app drives the migration runner itself; Dockerfile CMDs and migrate scripts use the chassis
//   signoff            no shared sign-off helper defined in an app; no cloned code across the apps' sign-off modules
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, relative } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(ROOT);
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };

const API_DIRS = readdirSync("apps").filter((d) => /-api$/.test(d)).map((d) => `apps/${d}`);
const DOMAIN = ["apps/dopams-api", "apps/forensic-api", "apps/social-media-api"];
const isTest = (p) => /(^|\/)(__tests__|__fixtures__|testing|test|fixtures)(\/|$)|\.(test|spec)\.[cm]?[jt]s$|(^|\/)test-[^/]*$/.test(p);
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === "dist") continue;
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.[cm]?[jt]s$/.test(e) && !/\.d\.ts$/.test(e)) out.push(p);
  }
  return out;
}
const srcFiles = (dirs, sub = "src") => dirs.flatMap((d) => walk(join(d, sub))).filter((p) => !isTest(relative(ROOT, p)));
const read = (p) => readFileSync(p, "utf8");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const CATS = {
  logger: { names: ["logger.ts"], dirs: ["src"] },
  redact: { names: ["redact.ts"], dirs: ["src"] },
  auth: { names: ["auth.ts"], dirs: ["src"] },
  migrate: { names: ["migrate-runner.ts", "migrate.ts"], dirs: ["src", "scripts"] },
  signoff: { names: ["ai-signoff-registry.ts"], dirs: ["src"] },
};

const mode = process.argv[2];
const arg = process.argv[3] ?? "";

if (mode === "copies") {
  for (const cat of arg.split(",").filter(Boolean)) {
    const c = CATS[cat];
    if (!c) { red(`unknown category ${cat}`); continue; }
    const hits = API_DIRS.flatMap((d) => c.dirs.flatMap((s) => walk(join(d, s))))
      .filter((p) => !isTest(p) && c.names.some((n) => basename(p).replace(/\.[cm]?js$/, ".ts") === n));
    hits.length === 0 ? ok(`no ${cat} copy (${c.names.join(", ")}) in apps/*-api/{${c.dirs.join(",")}}`) : red(`${cat} copies remain: ${hits.join(", ")}`);
  }
} else if (mode === "shims") {
  const bad = [];
  for (const f of srcFiles(API_DIRS)) {
    const s = strip(read(f));
    if (/export\s*\{[^}]*\b(logInfo|logWarn|logError|redactValue|createLogger)\b[^}]*\}\s*from/.test(s)) bad.push(f);
    const stmts = s.split(/;\s*|\n/).map((x) => x.trim()).filter(Boolean);
    if (stmts.length > 0 && stmts.every((x) => /^export\s+(type\s+)?(\*|\{[^}]*\})\s+from\s+["']@puda\/api-core["']$/.test(x))) bad.push(`${f} (pure re-export of api-core)`);
  }
  bad.length === 0 ? ok("no module in apps/*-api/src re-exports api-core logger/redact (no shims)") : red(`shim modules: ${[...new Set(bad)].join(", ")}`);
  // Every former importer now imports from the chassis directly.
  const rel = [];
  for (const f of srcFiles(API_DIRS).concat(API_DIRS.flatMap((d) => walk(join(d, "src"))).filter((p) => isTest(p)))) {
    const s = read(f);
    if (/from\s+["'](\.{1,2}\/)+(logger|redact)["']/.test(s) || /import\(\s*["'](\.{1,2}\/)+(logger|redact)["']\s*\)/.test(s)) rel.push(f);
  }
  rel.length === 0 ? ok("no import of a local ./logger or ./redact module (tests included)") : red(`local logger/redact imports: ${rel.join(", ")}`);
} else if (mode === "auth") {
  const defs = [];
  const re = /\b(function\s+(isStepUpFresh|requireStepUp|sendStepUpRequired|currentStepUp|registerMfaEnforcement|registerStepUpEnforcement|registerAuthMiddleware|registerPlatformAuth)\b|(const|let)\s+(isStepUpFresh|requireStepUp|sendStepUpRequired|currentStepUp|PUBLIC_ROUTES|STEPUP_VALIDITY_SECONDS)\s*=|new\s+AsyncLocalStorage\s*<\s*StepUpContext)/;
  for (const f of srcFiles(API_DIRS)) { const m = strip(read(f)).match(re); if (m) defs.push(`${f} (${m[0].trim()})`); }
  defs.length === 0 ? ok("step-up helpers and per-app auth wiring are defined only in api-core") : red(`auth plumbing still defined in apps: ${defs.join("; ")}`);
  const direct = srcFiles(DOMAIN).filter((f) => /\bcreatePlatformTokenAuth\s*\(/.test(strip(read(f))));
  direct.length === 0 ? ok("domain APIs call no createPlatformTokenAuth(...) themselves (registerPlatformAuth from api-core)") : red(`createPlatformTokenAuth wired in app code: ${direct.join(", ")}`);
  for (const d of DOMAIN) {
    const uses = srcFiles([d]).some((f) => /\bregisterPlatformAuth\s*\(/.test(strip(read(f))) && /from\s+["']@puda\/api-core["']/.test(read(f)));
    uses ? ok(`${d} registers auth via api-core registerPlatformAuth`) : red(`${d} does not call registerPlatformAuth from @puda/api-core`);
  }
} else if (mode === "health") {
  const bad = [];
  for (const f of srcFiles(DOMAIN.concat(["apps/kavach-api"]))) {
    if (f.includes("/worker/")) continue; // kavach worker: separate non-HTTP-API process with its own probe server (D-P3-3)
    const s = strip(read(f));
    if (/\.(get|route|head)\s*\(\s*["'`]\/(health|ready)["'`]/.test(s) || /url\s*:\s*["'`]\/(health|ready)["'`]/.test(s)) bad.push(f);
  }
  bad.length === 0 ? ok("domain APIs register no /health or /ready route themselves") : red(`own /health or /ready routes: ${bad.join(", ")}`);
  for (const d of DOMAIN) {
    const uses = srcFiles([d]).some((f) => /\b(registerHealthRoutes)\s*\(/.test(strip(read(f))));
    uses ? ok(`${d} uses api-core registerHealthRoutes`) : red(`${d} does not call registerHealthRoutes`);
  }
  const ab = read("packages/api-core/src/app-builder.ts");
  /\bregisterHealthRoutes\s*\(/.test(strip(ab)) ? ok("api-core createApp uses registerHealthRoutes") : red("createApp does not use registerHealthRoutes");
  const ci = read(".github/workflows/ci.yml");
  const m = ci.match(/check-platform-conformance\.mjs\s+--enforce\s+(\S+)\s+--services\s+(\S+)/);
  if (m && m[1].split(",").includes("CF-HEALTH") && ["CF-TOKEN", "CF-NO-LOCAL-LOGIN"].every((r) => m[1].split(",").includes(r))) ok(`ci.yml enforces ${m[1]}`);
  else red("ci.yml conformance step does not enforce CF-HEALTH alongside CF-TOKEN,CF-NO-LOCAL-LOGIN");
  if (m && ["dopams", "forensic", "social-media", "kavach", "identity-postings"].every((s) => m[2].split(",").includes(s))) ok(`ci.yml conformance services: ${m[2]}`);
  else red("ci.yml conformance --services must list dopams,forensic,social-media,kavach,identity-postings");
} else if (mode === "migrate") {
  const own = srcFiles(API_DIRS).concat(API_DIRS.flatMap((d) => walk(join(d, "scripts")).filter((p) => !isTest(p))))
    .filter((f) => /\brunMigrations\s*\(/.test(strip(read(f))) || /readdir(Sync)?\s*\([^)]*migrations/i.test(strip(read(f))));
  own.length === 0 ? ok("no app calls runMigrations(...) or lists its migrations directory itself") : red(`app-side migration drivers: ${own.join(", ")}`);
  for (const a of ["dopams", "forensic", "social-media", "kavach", "platform"]) {
    const pkg = JSON.parse(read(`apps/${a}-api/package.json`));
    const s = pkg.scripts?.migrate ?? "";
    if (s && !/migrate-runner|scripts\/migrate/.test(s) && /api-core/.test(s)) ok(`apps/${a}-api "migrate" script runs the chassis: ${s}`);
    else red(`apps/${a}-api "migrate" script must run the api-core chassis entry point (got: ${JSON.stringify(s)})`);
    const df = read(`Dockerfile.${a}-api`);
    const cmd = (df.match(/^CMD\s+(.*)$/m) || [])[1] ?? "";
    if (cmd && !/migrate-runner|scripts\/migrate/.test(cmd) && /api-core/.test(cmd.split("&&")[0])) ok(`Dockerfile.${a}-api CMD migrates via the chassis`);
    else red(`Dockerfile.${a}-api CMD must start with the api-core migration entry point (got: ${cmd})`);
  }
  // Executable / deploy surfaces only (tests that import a deleted module fail on their own; docs are history).
  const surfaces = ["Dockerfile*", "**/Dockerfile*", "docker-compose*.yml", "**/docker-compose*.yml", "deploy/**", "**/package.json", "project.config.yaml", "services/**", "scripts/*.sh", ".github/**", "apps/*/src/**"];
  let refs = [];
  try {
    refs = execFileSync("git", ["grep", "-l", "-E", "(dopams|forensic|social-media|kavach|platform)-api/.*migrate-runner|(dopams|forensic|social-media|kavach|platform)-api/(dist/)?scripts/migrate\\.(ts|js)|dist/(apps/platform-api/src/)?migrate-runner\\.js", "--", ...surfaces], { encoding: "utf8" }).trim().split("\n").filter(Boolean)
      .filter((f) => !isTest(f) && !/^\.claude\//.test(f));
  } catch { refs = []; }
  refs.length === 0 ? ok("no deploy/runtime reference to migrate-runner or scripts/migrate.(ts|js)") : red(`stale references: ${refs.join(", ")}`);
} else if (mode === "signoff") {
  const defs = [];
  const re = /\b(function\s+(localActor|localUserId|transitionOrThrow)\b|(const|let)\s+(localActor|localUserId|transitionOrThrow)\s*=)/;
  for (const f of srcFiles(DOMAIN)) { const m = strip(read(f)).match(re); if (m) defs.push(`${f} (${m[0].trim()})`); }
  defs.length === 0 ? ok("localActor / localUserId / transitionOrThrow defined only in @puda/ai-signoff") : red(`sign-off helpers still defined in apps: ${defs.join("; ")}`);
  // Clone check: any window of W consecutive normalized code lines shared by two different apps' sign-off modules.
  const W = 6;
  const noImports = (s) => s.replace(/^\s*import\s[\s\S]*?from\s*["'][^"']+["'];?/gm, "").replace(/^\s*export\s*(type\s*)?\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?/gm, "");
  const norm = (s) => noImports(strip(s)).split("\n").map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => l && !/^(import|export \{|export type|\}|\);|\]|\},?|\)|\);?|\]\)?;?|\/\/)/.test(l) && l.length > 3)
    .map((l) => l.replace(/\b(dopams|forensic|social-media|socialMedia|sm|DOPAMS|FORENSIC|SM|Dopams|Forensic|SocialMedia)\b/g, "X"));
  // Sign-off plumbing roles (D-P3-6): legacy-state registry/handlers and the audit / route wiring, wherever they live now.
  const ROLE = /\b(LegacyState(Handler|Registry)|registerAiSignoffRoutes|assertRegistryComplete|resolveSignoffPrincipal|logAuditFailure)\b/;
  const files = srcFiles(DOMAIN).filter((f) => ROLE.test(strip(read(f))));
  const seen = new Map();
  const clones = new Set();
  for (const f of files) {
    const app = f.split("/")[1];
    const lines = norm(read(f));
    for (let i = 0; i + W <= lines.length; i++) {
      const key = lines.slice(i, i + W).join("\n");
      const prev = seen.get(key);
      if (prev && prev.app !== app) clones.add(`${prev.f} ~ ${f}: "${lines[i].slice(0, 70)}"`);
      else if (!prev) seen.set(key, { app, f });
    }
  }
  new Set(files.map((f) => f.split("/")[1])).size === 3 ? ok(`sign-off role modules: ${files.join(", ")}`) : red(`expected sign-off role modules in each of the 3 domain APIs, found: ${files.join(", ") || "none"}`);
  clones.size === 0 ? ok(`no ${W}-line clone across the domain sign-off modules`) : red(`${clones.size} cloned windows across apps, e.g. ${[...clones].slice(0, 4).join(" | ")}`);
} else {
  red(`unknown mode ${mode}`);
}
process.exit(fail);
