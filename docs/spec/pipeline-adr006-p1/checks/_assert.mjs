#!/usr/bin/env node
// Oracle-owned static assertions for ADR-006 Phase 1 (run by the DRIVER). Usage: node _assert.mjs <mode> [args]
//   forbidden <app...>   no local-auth / session-table identifiers in apps/<app>-api/src (non-test files)
//   routes               no credential route outside apps/platform-api (apps/*-api/src, domains/**)
//   ui <ui...>           no password input / login screen in apps/<ui>/src (non-test files)
//   dead                 retired launch/local-auth API no longer exported or imported
//   decisions            docs/spec/adr006-p1/decisions.md carries D-P1-1..6 and the superseded requirements
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { execSync } from "node:child_process";

const ROOT = execSync("git rev-parse --show-toplevel").toString().trim();
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };

const isTest = (p) => /(__tests__|\/tests?\/|\.test\.|\.spec\.|\/fixtures\/|\/e2e\/)/.test(p);
function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}
function scan(files, patterns) {
  const hits = [];
  for (const f of files) {
    if (isTest(f)) continue;
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const re of patterns) if (re.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1} ${line.trim().slice(0, 100)}`);
    });
  }
  return hits;
}
const report = (label, hits) => (hits.length === 0 ? ok(label) : red(`${label}\n${hits.slice(0, 12).map((h) => `       ${h}`).join("\n")}`));

const FORBIDDEN = [
  /auth_token_denylist/, /auth_session_activity/, /sso_launch_nonce/, /stepup_session/, /password_hash/, /tokens_revoked_before/,
  /\bJWT_SECRET\b/, /\bDEV_JWT_SECRET\b/, /\bSignJWT\b/, /\bcreateAuthMiddleware\b/, /\bcreateAuthRoutes\b/, /\bregisterPlatformSsoRoute\b/,
  /\bregisterAuthConfigRoute\b/, /\bverifyPassword\b/, /\bhashPassword\b/, /\bgenerateToken\b/, /\brevokeAllUserTokens\b/,
  /kavach_session\b/, /platform-sso/, /\bsessionSecretFrom\b/, /\bcreatePgRevocationStore\b/,
  /\bcreateOidcAuth\b/, /\bcreateOidcRoutes\b/, /\bmfa_(enabled|secret_enc|backup_codes_enc|enrolled_at)\b/,
  /\bfailed_login_attempts\b/, /\blocked_until\b/, /\blast_failed_login\b/,
];
const ROUTE = /\.(get|post|put|patch|delete|route|all)\s*\(\s*["'`][^"'`]*\/(login|logout|ldap|otp|mfa|oidc|password|refresh|platform-sso)(\/|["'`?]|$)|url\s*:\s*["'`][^"'`]*\/(login|logout|ldap|otp|mfa|oidc|password|refresh|platform-sso)(\/|["'`?]|$)|@\w+\.(get|post|put|patch|delete|api_route)\(\s*["'][^"']*\/(login|logout|ldap|otp|mfa|password|refresh)/;

const [mode, ...args] = process.argv.slice(2);
if (mode === "forbidden") {
  for (const app of args) {
    report(`apps/${app}-api/src free of local-auth/session identifiers`, scan(walk(join(ROOT, `apps/${app}-api/src`), [".ts"]), FORBIDDEN));
    const seeds = walk(join(ROOT, `apps/${app}-api`), [".ts", ".sql", ".mjs"]).filter((f) => /\/(seed|scripts)\//.test(f) && !/migrations/.test(f));
    report(`apps/${app}-api seeds/scripts set no passwords`, scan(seeds, [/password_hash/, /\bhashPassword\b/, /failed_login_attempts/, /mfa_secret_enc/]));
  }
} else if (mode === "routes") {
  const files = [
    ...readdirSync(join(ROOT, "apps")).filter((d) => d.endsWith("-api") && d !== "platform-api").flatMap((d) => walk(join(ROOT, "apps", d, "src"), [".ts"])),
    ...walk(join(ROOT, "domains"), [".ts", ".py"]),
  ];
  report(`no credential route outside apps/platform-api (${files.length} files scanned)`, scan(files, [ROUTE]));
  const self = ['app.post("/api/v1/auth/login"', "@router.post('/login')", 'url: "/api/v1/auth/refresh"'].every((s) => ROUTE.test(s));
  self ? ok("route pattern self-test") : red("route pattern self-test");
} else if (mode === "ui") {
  for (const ui of args) {
    const files = walk(join(ROOT, `apps/${ui}/src`), [".ts", ".tsx"]);
    report(`apps/${ui}/src has no password input`, scan(files, [/type\s*=\s*\{?\s*["']password["']/, /autoComplete\s*=\s*\{?\s*["']current-password/]));
    report(`apps/${ui}/src calls no local login endpoint`, scan(files, [/\/api\/v1\/auth\/(login|ldap|platform-sso)/]));
  }
} else if (mode === "dead") {
  const pkgs = [...walk(join(ROOT, "packages"), [".ts"]), ...walk(join(ROOT, "apps"), [".ts", ".tsx"])];
  report("retired launch/local-auth API neither exported nor imported", scan(pkgs, [
    /\bmintLaunchToken\b/, /\bLAUNCH_TOKEN_TYP\b/, /\bregisterPlatformSsoRoute\b/, /\bcreateAuthRoutes\b/, /\bregisterAuthConfigRoute\b/,
    /from\s+["'][^"']*local-auth["']/, /\bverifyPlatformToken\b[^\n]*launch/,
  ]));
} else if (mode === "decisions") {
  const f = join(ROOT, "docs/spec/adr006-p1/decisions.md");
  if (!existsSync(f)) { red("decisions.md missing"); } else {
    const s = readFileSync(f, "utf8");
    for (const id of ["D-P1-1", "D-P1-2", "D-P1-3", "D-P1-4", "D-P1-5", "D-P1-6"]) (new RegExp(`^#+ .*${id}\\b`, "m").test(s) ? ok : red)(`decisions.md heading ${id}`);
    for (const t of ["at+jwt", "pp_at_", "PPB-002", "AM-PPB003", "FR-015", "stepup_session", "300"]) (s.includes(t) ? ok : red)(`decisions.md mentions ${t}`);
  }
} else {
  red(`unknown mode ${mode}`);
}
process.exit(fail);
