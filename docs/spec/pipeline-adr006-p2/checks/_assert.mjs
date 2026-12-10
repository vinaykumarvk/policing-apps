#!/usr/bin/env node
// Oracle-owned static assertions for ADR-006 Phase 2 (run by the DRIVER). Usage: node _assert.mjs <mode> [args]
//   routes-table           docs/spec/adr006-p2/edge-routes.json equals the D-P2-1 table pinned below
//   decisions              docs/spec/adr006-p2/decisions.md carries D-P2-1..8 and the superseded items
//   apibase                the three domain UIs build requests as `${apiBaseUrl}/v1/...` with apiBaseUrl /api/<aud>
//   bundle <ui> <aud> <mount>   apps/<ui>/dist: base path, API base, no foreign host
//   launch                 platform-api has no absolute default target for the four mounted domains
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { execSync } from "node:child_process";

const ROOT = execSync("git rev-parse --show-toplevel").toString().trim();
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));
function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}
const read = (p) => readFileSync(join(ROOT, p), "utf8");

export const MOUNTS = [
  { audience: "dopams", ui_mount: "/dopams/", api_prefix: "/api/dopams/", ui_host_env: "DOPAMS_UI_HOST", api_host_env: "DOPAMS_API_HOST", launch_slug: "dopams", ui: "dopams-ui" },
  { audience: "forensic", ui_mount: "/forensic/", api_prefix: "/api/forensic/", ui_host_env: "FORENSIC_UI_HOST", api_host_env: "FORENSIC_API_HOST", launch_slug: "forensic", ui: "forensic-ui" },
  { audience: "social-media", ui_mount: "/social/", api_prefix: "/api/social-media/", ui_host_env: "SOCIAL_MEDIA_UI_HOST", api_host_env: "SOCIAL_MEDIA_API_HOST", launch_slug: "social-media", ui: "social-media-ui" },
  { audience: "kavach", ui_mount: "/kavach/", api_prefix: "/api/kavach/", ui_host_env: "KAVACH_UI_HOST", api_host_env: "KAVACH_API_HOST", launch_slug: "kavach", ui: "kavach-ui" },
];

function routesTable() {
  const p = "docs/spec/adr006-p2/edge-routes.json";
  if (!existsSync(join(ROOT, p))) return red(`${p} missing`);
  let t; try { t = JSON.parse(read(p)); } catch (e) { return red(`${p} is not JSON: ${e.message}`); }
  check(t.version === 1, "edge-routes.json version 1");
  check(Array.isArray(t.mounts) && t.mounts.length === 4, "edge-routes.json has exactly four mounts", `${t.mounts?.length}`);
  for (const m of MOUNTS) {
    const g = (t.mounts ?? []).find((x) => x.audience === m.audience);
    if (!g) { red(`mount ${m.audience} missing`); continue; }
    for (const k of ["ui_mount", "api_prefix", "ui_host_env", "api_host_env", "launch_slug"]) check(g[k] === m[k], `${m.audience}.${k} = ${m[k]}`, `got ${g[k]}`);
    check(g.upstream_api_path === "/api/", `${m.audience}.upstream_api_path = /api/`, `got ${g.upstream_api_path}`);
  }
  const plat = (t.platform ?? []).map((x) => x.path);
  for (const p2 of ["/api/v1/platform/", "/domains/"]) check(plat.includes(p2), `platform route ${p2} listed`);
  // The /kavach/api/ alias was retired after the Phase 2 cutover (operator amendment 2026-12-11).
  check(!(t.aliases ?? []).some((x) => x.path === "/kavach/api/"), "alias /kavach/api/ no longer routed");
  check((t.retired_aliases ?? []).some((x) => x.path === "/kavach/api/"), "alias /kavach/api/ recorded as retired");
}

function decisions() {
  const p = "docs/spec/adr006-p2/decisions.md";
  if (!existsSync(join(ROOT, p))) return red(`${p} missing`);
  const d = read(p);
  for (let i = 1; i <= 8; i++) check(new RegExp(`^#{1,4} .*D-P2-${i}\\b`, "m").test(d), `decisions.md heading D-P2-${i}`);
  for (const k of ["D-P1-2", "R-P1-1", "AM-P05-M2", "PLATFORM_COOKIE_DOMAIN", "Path=/api/", "TOKEN_MISSING", "RATE_LIMITED", "X-Platform-Edge", "PLATFORM_EDGE_ORIGIN", "/social/", "/api/social-media/"]) {
    check(d.includes(k), `decisions.md mentions ${k}`);
  }
}

function apibase() {
  for (const m of MOUNTS.filter((x) => x.audience !== "kavach")) {
    const files = walk(join(ROOT, `apps/${m.ui}/src`), [".ts", ".tsx"]);
    const left = [];
    for (const f of files) {
      readFileSync(f, "utf8").split("\n").forEach((l, i) => { if (/\$\{\s*apiBaseUrl\s*\}\/api\//.test(l)) left.push(`${relative(ROOT, f)}:${i + 1}`); });
    }
    check(left.length === 0, `${m.ui}: no \`\${apiBaseUrl}/api/\` left (src and tests)`, `${left.length}: ${left.slice(0, 4).join(" ")}`);
    const types = read(`apps/${m.ui}/src/types.ts`);
    check(types.includes(`"${m.api_prefix.slice(0, -1)}"`), `${m.ui}: apiBaseUrl defaults to "${m.api_prefix.slice(0, -1)}"`);
    const vite = read(`apps/${m.ui}/vite.config.ts`);
    check(new RegExp(`base:\\s*["'\`]${m.ui_mount}["'\`]`).test(vite), `${m.ui}: vite base ${m.ui_mount}`);
    const pa = read(`apps/${m.ui}/src/platformAuth.ts`);
    check(!/localhost:8088/.test(pa) && !/VITE_PLATFORM_(WEB|API)_URL/.test(pa), `${m.ui}: platformAuth has no localhost:8088 / VITE_PLATFORM_* default`);
    check(pa.includes(m.api_prefix) || pa.includes("apiBaseUrl"), `${m.ui}: isAppApi scoped to the app's API prefix`);
  }
  const ks = read("apps/kavach-ui/src/auth/session.ts");
  check(/["'`]\/api\/kavach["'`]/.test(ks) && !/BASE_URL\}api/.test(ks), "kavach-ui: API base /api/kavach");
}

function bundle(ui, aud, mount) {
  const dist = join(ROOT, `apps/${ui}/dist`);
  if (!existsSync(dist)) return red(`apps/${ui}/dist missing`);
  const files = walk(dist, [".js", ".html", ".css"]);
  const all = files.map((f) => readFileSync(f, "utf8")).join("\n");
  check(all.includes(`/api/${aud}`), `${ui} bundle calls /api/${aud}`);
  for (const bad of ["localhost:8088", "police-dopams.adssoftek.com", "police-forensic.adssoftek.com", "police-smmt.adssoftek.com", "police-case-history.adssoftek.com", "/kavach/api"]) {
    check(!all.includes(bad), `${ui} bundle has no ${bad}`);
  }
  const index = readFileSync(join(dist, "index.html"), "utf8");
  const assets = [...index.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((m) => m[1]);
  check(assets.length > 0 && assets.every((a) => a.startsWith(`${mount}assets/`)), `${ui} index.html assets under ${mount}assets/`, assets.slice(0, 3).join(" "));
}

function launch() {
  const files = walk(join(ROOT, "apps/platform-api/src"), [".ts"]).filter((f) => !/__tests__|\.test\./.test(f));
  const hits = [];
  for (const f of files) readFileSync(f, "utf8").split("\n").forEach((l, i) => {
    if (/https?:\/\/(police-dopams|police-forensic|police-smmt)\./.test(l)) hits.push(`${relative(ROOT, f)}:${i + 1}`);
  });
  check(hits.length === 0, "platform-api has no absolute launch default for dopams/forensic/social-media", hits.join(" "));
}

const [, , mode, ...args] = process.argv;
({ "routes-table": routesTable, decisions, apibase, bundle: () => bundle(...args), launch }[mode] ?? (() => { console.error(`unknown mode ${mode}`); process.exit(2); }))();
process.exit(fail);
