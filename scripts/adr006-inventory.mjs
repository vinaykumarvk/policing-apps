#!/usr/bin/env node
// ADR-006 Phase 0 / P0-01: reproducible current-state inventory of the policing estate.
//
//   node scripts/adr006-inventory.mjs          print the inventory JSON to stdout (2-space indent, trailing newline)
//   node scripts/adr006-inventory.mjs --check  exit 0 when docs/spec/adr006-p0/inventory.json equals fresh output, else 1
//
// Facts come only from files tracked in this git repo (read from the working tree); no network access. Output is
// deterministic: repo-relative paths, no timestamps, object keys sorted, arrays sorted. Each ADR-006 Context item 1-7
// maps to at least one inventory field (see CONTEXT_MAP). Heuristics are regex based (no AST) and are documented next
// to each detector so later phases can tell a detection gap from a real absence.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SCRIPT), "..");
export const INVENTORY_PATH = "docs/spec/adr006-p0/inventory.json";
const ADR_PATH = "docs/adr/006-unified-police-platform-microservices.md";
const SHARED_LIBS = ["packages/case-core", "packages/evidence-core"];

/** ADR-006 Context item → inventory fields that record it. */
export const CONTEXT_MAP = {
  "1-one-login-per-app": ["auth_surfaces", "scope_enforcement"],
  "2-one-ui-per-app": ["services[kind=ui]", "app_registry"],
  "3-point-to-point-coupling": ["http_calls", "topics", "messaging"],
  "4-duplicated-core-data": ["core_entities", "databases", "database_servers"], // + shared_identifiers (empty = none found)
  "5-copied-service-plumbing": ["duplicates"],
  "6-no-live-cross-app-view": ["fixture_reads"],
  "7-shared-domain-libraries": ["shared_libs"],
};

// ------------------------------------------------------------------------------------------------ file access
const TEST_PATH = /(^|\/)(__tests__|__fixtures__|tests?|e2e|eval|fixtures|dist|build|node_modules|coverage)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test[-_][^/]*$|(^|\/)test_[^/]*\.py$/;
const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|py)$/;

function listFiles(root) {
  // tracked files only: local untracked files must not change the committed inventory
  const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const files = [...new Set(out.split("\0").filter(Boolean))];
  return files.filter((f) => {
    try {
      return statSync(path.join(root, f)).isFile();
    } catch {
      return false; // deleted in the working tree
    }
  }).sort();
}

function makeReader(root) {
  const cache = new Map();
  return (rel) => {
    if (!cache.has(rel)) cache.set(rel, readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n"));
    return cache.get(rel);
  };
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const by = (...keys) => (a, b) => {
  for (const k of keys) {
    const r = cmp(String(a[k] ?? ""), String(b[k] ?? ""));
    if (r) return r;
  }
  return 0;
};
const uniqSorted = (xs) => [...new Set(xs)].sort();

// ------------------------------------------------------------------------------------------------ services
/** Owning top-level unit of a repo path: apps/x, domains/x, packages/x, services/x. */
function unitOf(rel) {
  const m = /^(apps|domains|packages|services)\/([^/]+)\//.exec(rel);
  return m ? { dir: `${m[1]}/${m[2]}`, name: m[2] } : null;
}

function classifyApp(name) {
  if (name === "platform-api") return "platform";
  if (name.endsWith("-api")) return "api";
  if (name.endsWith("-ui") || name === "platform-web") return "ui";
  if (name === "cctns-simulator") return "simulator";
  return null; // apps/api, apps/citizen, apps/officer: the PUDA workflow product, not the policing estate
}

// Frameworks from package.json dependencies (TS) and import/requirement lines (Python).
const TS_FRAMEWORKS = ["fastify", "express", "pg", "kafkajs", "react", "vite", "@puda/api-core", "@puda/authz"];
const PY_FRAMEWORKS = ["fastapi", "uvicorn", "psycopg", "sqlalchemy", "flask"];

function frameworksOf(serviceFiles, read) {
  const found = new Set();
  for (const f of serviceFiles) {
    if (TEST_PATH.test(f)) continue;
    if (f.endsWith("/package.json")) {
      const pkg = JSON.parse(read(f));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      for (const fw of TS_FRAMEWORKS) if (deps[fw]) found.add(fw);
    } else if (f.endsWith(".py") || /(requirements[^/]*\.(txt|lock)|pyproject\.toml)$/.test(f)) {
      const text = read(f);
      for (const fw of PY_FRAMEWORKS) {
        if (new RegExp(`^\\s*(from|import)\\s+${fw}\\b|^\\s*["']?${fw}\\b`, "m").test(text)) found.add(fw);
      }
    }
  }
  return [...found].sort();
}

/** External repos are read from the ADR-006 Context table ("separate repo (`name`, ...)"); repo name only.
 *  corroborated_by lists other tracked docs naming the repo (no network access, so nothing more can be verified). */
function externalRepos(read, files) {
  if (!files.includes(ADR_PATH)) return [];
  const text = read(ADR_PATH);
  const out = [];
  text.split("\n").forEach((line, i) => {
    const m = /^\|\s*([^|]+?)\s*\|[^|]*separate repo \(`([^`]+)`([^|]*)\|/.exec(line);
    if (!m) return;
    const deployed = /deployed as `([^`]+)`/.exec(m[3]);
    const adapters = [...line.matchAll(/`(domains\/[^`]+)`/g)].map((x) => x[1].replace(/\/$/, ""));
    out.push({
      id: m[2],
      path: m[2],
      kind: "external",
      repo: m[2],
      application: m[1],
      languages: /python|fastapi/i.test(line) ? ["python"] : [],
      deployed_as: deployed ? deployed[1] : null,
      in_repo_adapters: uniqSorted(adapters),
      source: `${ADR_PATH}:${i + 1}`,
      corroborated_by: files.filter((f) => /^docs\/discovery\/.*\.md$/.test(f) && read(f).includes(m[2])),
    });
  });
  return out;
}

function discoverServices(files, read) {
  const dirs = new Map();
  for (const f of files) {
    const u = unitOf(f);
    if (!u) continue;
    let kind = null;
    if (u.dir.startsWith("apps/")) kind = classifyApp(u.name);
    else if (u.dir.startsWith("domains/")) kind = "domain-adapter";
    else if (u.dir.startsWith("services/")) kind = "sidecar";
    if (!kind) continue;
    if (!dirs.has(u.dir)) dirs.set(u.dir, { id: u.name, path: u.dir, kind, files: [] });
    dirs.get(u.dir).files.push(f);
  }
  const services = [...dirs.values()].map((s) => {
    const langs = [];
    if (s.files.some((f) => /\.(ts|tsx|mts)$/.test(f) && !f.endsWith(".d.ts"))) langs.push("ts");
    if (s.files.some((f) => f.endsWith(".py"))) langs.push("python");
    const dockerfile = files.includes(`Dockerfile.${s.id}`) ? `Dockerfile.${s.id}` : null;
    const workspaces = s.files.filter((f) => f.endsWith("/package.json") && !TEST_PATH.test(f)).map((f) => path.posix.dirname(f));
    const out = { id: s.id, path: s.path, kind: s.kind, languages: langs.sort(), dockerfile, workspaces: uniqSorted(workspaces), frameworks: frameworksOf(s.files, read) };
    if (s.kind === "domain-adapter") {
      const code = s.files.filter((f) => CODE_EXT.test(f) && !TEST_PATH.test(f));
      out.stub = code.length <= 5; // knowledge: api/src has 3 files; iqw-api: one middleware module
    }
    return out;
  });
  return { services: [...services, ...externalRepos(read, files)].sort(by("path")), byDir: dirs };
}

const isBackend = (s) => ["api", "platform", "domain-adapter", "simulator", "sidecar"].includes(s.kind);

// ------------------------------------------------------------------------------------------------ auth surfaces
// Recognised: (a) auth modules = source files named *auth*/*session* or under an auth/ dir, flagged by what they do;
// (b) route literals whose path has a login/logout/refresh/otp/mfa/session/sso/... segment; (c) migration tables
// holding session / token / MFA / OTP / lockout / nonce state.
const AUTH_ROUTE_WORDS = new Set(["login", "logout", "refresh", "otp", "mfa", "session", "sessions", "sso", "ldap", "oidc", "saml", "password", "totp", "stepup", "step-up", "reverify", "callback"]);
const AUTH_TABLE = /(session|token|mfa|otp|revoc|lockout|nonce|password|totp|credential|stepup|denylist)/;
const AUTH_FACTORIES = ["createAuthRoutes", "createAuthMiddleware", "createOidcAuth", "createOidcRoutes", "createLdapAuth", "registerPlatformSsoRoute", "registerDirectLoginGate", "registerAuthConfigRoute"];
const AUTH_MODULE = /(^|\/)(auth\/[^/]+|[^/]*auth[^/]*|[^/]*session[^/]*)\.(ts|py)$/;

function authModuleDetail(text) {
  const flags = [];
  if (/\bSignJWT\b|\bjwt\.sign\(|\bjwtSign\(|\.sign\(\s*\{/.test(text)) flags.push("issues-local-token");
  if (/createRemoteJWKSet|jwks/i.test(text)) flags.push("verifies-platform-token");
  if (/setCookie|set-cookie|Set-Cookie/.test(text)) flags.push("sets-cookie");
  if (/\b(bcrypt|argon2|scrypt)\b|password_hash|passwordHash|verifyPassword|hashPassword/.test(text)) flags.push("checks-password");
  if (/\b(totp|otp|mfa)\b/i.test(text)) flags.push("mfa-otp");
  if (/revocation|denylist|deny-list|revoke/i.test(text)) flags.push("revocation");
  return flags.length ? flags.join(",") : "auth-module";
}

function scanAuth(svc, files, read) {
  const out = [];
  for (const f of files) {
    if (TEST_PATH.test(f) || /(^|\/)scripts\//.test(f)) continue;
    if (CODE_EXT.test(f)) {
      const text = read(f);
      if (AUTH_MODULE.test(f.slice(svc.path.length))) out.push({ service: svc.id, file: f, kind: "auth-module", detail: authModuleDetail(text), line: 1 });
      for (const m of text.matchAll(/["'`](\/[A-Za-z0-9_\-./:${}]*)["'`]/g)) {
        const route = m[1];
        const words = route.toLowerCase().split(/[/]/).flatMap((seg) => [seg, ...seg.split("-")]);
        const hit = words.filter((w) => AUTH_ROUTE_WORDS.has(w));
        // "refresh"/"callback" alone are too generic (e.g. /units/refresh-cache): require an auth/token context
        const strong = hit.some((w) => w !== "refresh" && w !== "callback") || /auth|token/.test(route);
        if (hit.length && strong) out.push({ service: svc.id, file: f, kind: "route", detail: route, line: lineOf(text, m.index) });
      }
      // login/session routes contributed by the shared @puda/api-core auth factories
      if (/["']@puda\/api-core["']/.test(text)) {
        for (const fn of AUTH_FACTORIES) {
          const m = new RegExp(`\\b${fn}\\s*\\(`).exec(text);
          if (m) out.push({ service: svc.id, file: f, kind: "shared-auth-factory", detail: `@puda/api-core:${fn}`, line: lineOf(text, m.index) });
        }
      }
    } else if (f.endsWith(".sql")) {
      const text = read(f);
      for (const m of text.matchAll(/create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/gi)) {
        const table = m[1].replace(/"/g, "").toLowerCase();
        if (AUTH_TABLE.test(table.split(".").pop())) out.push({ service: svc.id, file: f, kind: "session-table", detail: table, line: lineOf(text, m.index) });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ databases
// Sources: every docker-compose*.yml (root + deploy/) and deploy/**/*.sh env generators. A compose `${VAR:-}` is resolved
// through the KEY='postgres://.../db' assignments of an env generator in the same directory.
const DB_URL = /\b((?:[A-Z][A-Z0-9_]*_)?DATABASE_URL)\s*[:=]\s*['"]?(?:\$\{[A-Z_]+:-\}|postgres(?:ql)?:\/\/[^'"\s]*?\/([a-z][a-z0-9_]*))/;

function composeServiceDir(block, name, appIds) {
  const m = /\b(apps|domains)\/([a-z0-9-]+)/.exec(block) || /Dockerfile\.([a-z0-9-]+)/.exec(block) || /image:\s*[^\s]*\/([a-z0-9-]+):/.exec(block);
  const cand = m ? (m[2] ?? m[1]) : name;
  return appIds.has(cand) ? cand : name;
}

function scanDatabases(files, read, appIds) {
  const out = [];
  const servers = [];
  const composeFiles = files.filter((f) => (/^docker-compose[^/]*\.ya?ml$/.test(f)) ||
    (f.startsWith("deploy/") && (/\/docker-compose[^/]*\.ya?ml$/.test(f) || /^deploy\/docker-compose\/[^/]+\.ya?ml$/.test(f))));
  const envGenerators = files.filter((f) => f.startsWith("deploy/") && f.endsWith(".sh"));
  const envDb = new Map(); // dir -> VAR -> {db, source}
  for (const f of envGenerators) {
    read(f).split("\n").forEach((line, i) => {
      const m = /^\s*((?:[A-Z][A-Z0-9_]*_)?DATABASE_URL)=['"]?postgres(?:ql)?:\/\/[^'"\s]*?\/([a-z][a-z0-9_]*)/.exec(line);
      if (!m) return;
      const dir = path.posix.dirname(f);
      if (!envDb.has(dir)) envDb.set(dir, new Map());
      envDb.get(dir).set(m[1], { db: m[2], source: `${f}:${i + 1}` });
    });
  }
  for (const f of composeFiles) {
    const text = read(f);
    const lines = text.split("\n");
    let inServices = false;
    let current = null;
    const blocks = [];
    lines.forEach((line, i) => {
      if (/^services:\s*$/.test(line)) { inServices = true; return; }
      if (/^\S/.test(line)) { inServices = false; current = null; return; }
      if (!inServices) return;
      const s = /^  ([a-z0-9][a-z0-9_.-]*):\s*$/.exec(line);
      if (s) { current = { name: s[1], start: i, lines: [] }; blocks.push(current); return; }
      if (current) current.lines.push({ line, n: i + 1 });
    });
    for (const b of blocks) {
      const blockText = b.lines.map((l) => l.line).join("\n");
      const service = composeServiceDir(blockText, b.name, appIds);
      // database servers: postgres-family images or a build context that is a *-db directory (e.g. deploy/kavach-db)
      const image = /^\s{4}image:\s*["']?([^\s"'#]+)/m.exec(blockText)?.[1] ?? null;
      const buildRaw = /^\s{4}build:\s*([^\s{#][^\s#]*)/m.exec(blockText)?.[1] ?? /^\s{6}context:\s*([^\s#]+)/m.exec(blockText)?.[1] ?? null;
      const build = buildRaw ? path.posix.normalize(path.posix.join(path.posix.dirname(f), buildRaw)) : null;
      if ((image && /(^|\/)(postgres|pgvector|timescale)|-db:/.test(image)) || (build && /(^|\/)[a-z0-9-]*-db$/.test(build))) {
        const dockerfile = build && files.includes(`${build}/Dockerfile`) ? `${build}/Dockerfile` : null;
        servers.push({ compose_service: b.name, image, build, dockerfile, source: `${f}:${b.start + 1}` });
      }
      for (const { line, n } of b.lines) {
        const pg = /^\s*POSTGRES_DB:\s*['"]?([a-z][a-z0-9_]*)/.exec(line);
        if (pg) out.push({ service, compose_service: b.name, name: pg[1], env: "POSTGRES_DB", role: "database-container", source: `${f}:${n}` });
        const m = DB_URL.exec(line);
        if (!m) continue;
        let name = m[2];
        let resolved = null;
        if (!name) {
          const hit = envDb.get(path.posix.dirname(f))?.get(m[1]);
          if (hit) { name = hit.db; resolved = hit.source; }
        }
        if (!name) continue;
        const rec = { service, compose_service: b.name, name, env: m[1], role: /MIGRATOR/.test(m[1]) ? "migrator" : "client", source: `${f}:${n}` };
        if (resolved) rec.resolved_from = resolved;
        out.push(rec);
      }
    }
  }
  return { databases: out, servers };
}

// ------------------------------------------------------------------------------------------------ scope enforcement
// ADR Context 1 ("jurisdiction scope is enforced differently in each"): every backend module dedicated to scope /
// jurisdiction filtering, with a content hash so identical copies vs. per-app implementations are visible.
function scanScope(svc, read) {
  const out = [];
  for (const f of svc.files) {
    if (!CODE_EXT.test(f) || TEST_PATH.test(f) || /(^|\/)scripts\//.test(f)) continue;
    if (!/(scope|jurisdiction)[^/]*\.(ts|py)$/i.test(path.posix.basename(f))) continue;
    const text = read(f);
    const flags = [];
    if (/scopePaths|scope_paths|\bnodes\b|postings?/.test(text)) flags.push("token-scope");
    if (/\bWHERE\b|\bANY\(|\bLIKE\b|ltree|path\s*<@/i.test(text)) flags.push("sql-filter");
    out.push({ service: svc.id, file: f, mechanism: flags.length ? flags.join(",") : "other", sha256: sha256(text).slice(0, 16) });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ shared identifiers
// ADR Context 4 ("no shared identifier links the same person"): columns that would carry a cross-app person/entity id.
const SHARED_ID_COLUMN = /\b((?:global|master|platform|canonical|unified|registry)_(?:person|subject|entity|individual|accused)_(?:id|ref|key|uuid))\b/gi;

function scanSharedIdentifiers(backends, read) {
  const out = [];
  for (const s of backends) {
    for (const f of s.files) {
      if (!f.endsWith(".sql") || !/\/migrations\//.test(f)) continue;
      const text = read(f);
      for (const m of text.matchAll(SHARED_ID_COLUMN)) out.push({ service: s.id, column: m[1].toLowerCase(), file: f, line: lineOf(text, m.index) });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ http calls
// Service-to-service and outbound URL env vars READ by backend source: process.env.X, env.X, env["X"], need("X"),
// optUrl(env, "X"), os.getenv("X"), environ.get("X"). DATABASE_URL vars are in `databases`; *_HOST bind vars are skipped.
const URL_VAR = /\b([A-Z][A-Z0-9_]*_(?:URL|URI|ENDPOINT))\b/g;
const ESTATE_PREFIX = [
  [/^DOPAMS_/, "dopams-api"], [/^FORENSIC_/, "forensic-api"], [/^(SOCIAL_MEDIA|SM)_/, "social-media-api"],
  [/^KAVACH_/, "kavach-api"], [/^(DEFAULT_)?PLATFORM_/, "platform-api"], [/^ANALYTICS_/, "analytics"],
  [/^CCTNS_SIM_/, "cctns-simulator"], [/^KNOWLEDGE_/, "knowledge"], [/^IQW_/, "iqw-api"],
];

function classifyUrlVar(name) {
  let target = null;
  for (const [re, id] of ESTATE_PREFIX) if (re.test(name)) { target = id; break; }
  if (/JWKS|LOGIN_URL|^(OIDC|SAML|LDAP)_/.test(name)) return { kind: "identity", target };
  if (/^(MINIO|SIEM|REDIS|KAFKA|OTEL|S3)_/.test(name)) return { kind: "infrastructure", target: null };
  if (target) return { kind: "service", target };
  return { kind: "external", target: null };
}

function scanHttpCalls(svc, files, read) {
  const out = new Map();
  for (const f of files) {
    if (!CODE_EXT.test(f) || TEST_PATH.test(f) || /(^|\/)scripts\//.test(f)) continue;
    const text = read(f);
    for (const m of text.matchAll(URL_VAR)) {
      const name = m[1];
      if (/DATABASE_URL$/.test(name)) continue;
      const before = text.slice(Math.max(0, m.index - 24), m.index);
      if (!/(\benv\.|\benv\[\s*["'`]|getenv\(\s*["'`]|environ(?:\.get)?[([]\s*["'`]|\(\s*(?:env\s*,\s*)?["'`])$/.test(before)) continue;
      const key = `${name}\0${f}`;
      if (out.has(key)) continue;
      const { kind, target } = classifyUrlVar(name);
      out.set(key, { env: name, file: f, kind, service: svc.id, target, line: lineOf(text, m.index) });
    }
  }
  return [...out.values()];
}

// ------------------------------------------------------------------------------------------------ topics + messaging
// Kafka topic constants: `<NAME>TOPIC<...> = "<topic>"` or `topic: "<topic>"` literals. References: files that use a
// topic constant by name; role = consumer (subscribe/eachMessage), producer (producer + send), admin (createTopics).
function scanTopics(files, read, scope) {
  const defs = [];
  for (const f of files) {
    if (!CODE_EXT.test(f) || TEST_PATH.test(f) || !scope(f)) continue;
    const text = read(f);
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*TOPIC[A-Z0-9_]*)\s*(?::\s*[A-Za-z<>[\]]+\s*)?=\s*["'`]([a-z][a-z0-9_.-]*)["'`]/g)) {
      defs.push({ topic: m[2], file: f, constant: m[1], line: lineOf(text, m.index) });
    }
    for (const m of text.matchAll(/\btopic:\s*["'`]([a-z][a-z0-9_.-]*\.v[0-9]+[a-z0-9_.-]*)["'`]/g)) {
      defs.push({ topic: m[1], file: f, constant: null, line: lineOf(text, m.index) });
    }
  }
  const role = (text) => {
    const r = [];
    if (/\.subscribe\(|eachMessage/.test(text)) r.push("consumer");
    if (/producer[\s\S]{0,400}\.send\(|\.send\(\s*\{\s*topic/.test(text)) r.push("producer");
    if (/createTopics|fetchTopicOffsets|setOffsets/.test(text)) r.push("admin");
    return r.length ? r.join(",") : "reference";
  };
  return defs.map((d) => {
    const refs = [];
    if (d.constant) {
      const re = new RegExp(`\\b${d.constant}\\b`);
      for (const f of files) {
        if (f === d.file || !CODE_EXT.test(f) || TEST_PATH.test(f) || f.endsWith(".d.ts") || !scope(f)) continue;
        const text = read(f);
        if (re.test(text)) refs.push({ file: f, owner: unitOf(f)?.name ?? f, role: role(text) });
      }
    }
    return { ...d, dlq: d.topic.endsWith(".dlq"), references: refs.sort(by("file")) };
  });
}

// For library-owned messaging code (packages/*), used_by = backends that import one of that file's exports through the
// package name, i.e. the deployables that actually run it.
function scanMessaging(files, read, scope, backends) {
  const out = [];
  for (const f of files) {
    if (!CODE_EXT.test(f) || TEST_PATH.test(f) || f.endsWith(".d.ts") || !scope(f)) continue;
    const text = read(f);
    for (const [lib, re] of [["kafkajs", /from\s+["']kafkajs["']|require\(\s*["']kafkajs["']\s*\)/], ["bullmq", /from\s+["']bullmq["']/], ["amqplib", /from\s+["']amqplib["']/], ["nats", /from\s+["']nats["']/]]) {
      if (!re.test(text)) continue;
      const u = unitOf(f);
      const rec = { owner: u?.name ?? f, file: f, library: lib };
      if (u?.dir.startsWith("packages/") && files.includes(`${u.dir}/package.json`)) {
        const pkg = JSON.parse(read(`${u.dir}/package.json`)).name;
        const exported = [...text.matchAll(/^export\s+(?:async\s+)?(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
        const users = new Set();
        for (const b of backends) {
          for (const bf of b.files) {
            if (!CODE_EXT.test(bf) || TEST_PATH.test(bf) || /(^|\/)scripts\//.test(bf)) continue;
            const bt = read(bf);
            if (!bt.includes(`"${pkg}"`) && !bt.includes(`'${pkg}'`)) continue;
            if (exported.some((name) => new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(bt))) users.add(b.id);
          }
        }
        rec.used_by = [...users].sort();
      }
      out.push(rec);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ duplicates
// Same service-relative path (under src/) present in >= 2 backends; identical = byte-identical after CRLF->LF.
function scanDuplicates(backends, read) {
  const groups = new Map();
  for (const s of backends) {
    for (const f of s.files) {
      const rel = f.slice(s.path.length + 1);
      if (!rel.startsWith("src/") || !CODE_EXT.test(rel) || TEST_PATH.test(rel)) continue;
      if (!groups.has(rel)) groups.set(rel, []);
      groups.get(rel).push({ service: s.id, hash: sha256(read(f)) });
    }
  }
  const out = [];
  for (const [rel, members] of groups) {
    if (members.length < 2) continue;
    const variants = new Set(members.map((m) => m.hash)).size;
    out.push({
      file_name: path.posix.basename(rel),
      path: rel,
      services: members.map((m) => m.service).sort(),
      identical: variants === 1,
      variants,
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ core entities
// Tables per backend migration set whose name denotes a core policing entity (ADR Context 4).
const ENTITY_TABLE = [
  ["person", /(^|_)(person|persons|accused|subject|subjects|suspect|suspects|offender|offenders)(_|$)/],
  ["phone", /(^|_)(phone|phones|msisdn|cdr|mobile|imei)(_|$)/],
  ["fir", /(^|_)firs?(_|$)/],
  ["evidence", /(^|_)(evidence|custody|exhibit|exhibits)(_|$)/],
  ["case", /(^|_)(case|cases)(_|$)/],
  ["extracted_entity", /(^|_)(entity|entities)(_|$)/], // generic extracted persons/phones/handles (SM, Forensic, DOPAMS)
  ["user", /(^|_)(user|users)(_|$)/],
  ["posting", /(^|_)(posting|postings)(_|$)/],
];

function scanEntities(backends, read) {
  const out = [];
  for (const s of backends) {
    for (const f of s.files) {
      if (!f.endsWith(".sql") || !/\/migrations\//.test(f)) continue;
      const text = read(f);
      for (const m of text.matchAll(/create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/gi)) {
        const table = m[1].replace(/"/g, "").toLowerCase();
        const bare = table.split(".").pop();
        for (const [entity, re] of ENTITY_TABLE) {
          if (re.test(bare)) out.push({ entity, service: s.id, table, file: f, line: lineOf(text, m.index) });
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ fixture reads + app registry
function scanFixtureReads(backends, read) {
  const out = [];
  for (const s of backends) {
    for (const f of s.files) {
      if (!CODE_EXT.test(f) || TEST_PATH.test(f) || /(^|\/)scripts\//.test(f)) continue;
      const text = read(f);
      for (const m of text.matchAll(/(?:\bfrom\s+|\brequire\(\s*|readFileSync\(\s*)["'`]([^"'`]*fixtures\/[^"'`]+)["'`]/g)) {
        const target = m[1].startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])) : m[1];
        out.push({ service: s.id, file: f, fixture: target, line: lineOf(text, m.index) });
      }
    }
  }
  return out;
}

function scanAppRegistry(files, read) {
  const f = "apps/platform-api/src/app-registry.ts";
  if (!files.includes(f)) return [];
  const out = [];
  let id = null;
  read(f).split("\n").forEach((line, i) => {
    const idm = /^\s{4}id:\s*"([a-z0-9-]+)"/.exec(line);
    if (idm) id = idm[1];
    const lm = /^\s{4}launch_url:\s*"([^"]+)"/.exec(line);
    if (lm && id) out.push({ app_id: id, launch_url: lm[1], file: f, line: i + 1, hosted_in_platform_web: false });
  });
  return out;
}

// ------------------------------------------------------------------------------------------------ shared libs
function scanSharedLibs(files, read) {
  return SHARED_LIBS.filter((dir) => files.includes(`${dir}/package.json`)).map((dir) => {
    const pkg = JSON.parse(read(`${dir}/package.json`)).name;
    const esc = pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const depRe = new RegExp(`"${esc}"\\s*:`);
    // an import site uses the package name, or a relative path that resolves into the library directory
    const hits = (f, spec) => spec === pkg || spec.startsWith(`${pkg}/`) ||
      (spec.startsWith(".") && `${path.posix.normalize(path.posix.join(path.posix.dirname(f), spec))}/`.startsWith(`${dir}/`));
    const sites = [];
    const manifests = [];
    for (const f of files) {
      if (f.startsWith(`${dir}/`) || f.endsWith(".d.ts") || /(^|\/)(node_modules|dist)\//.test(f) || f.endsWith("package-lock.json")) continue;
      if (!/^(apps|domains|packages|services)\//.test(f)) continue;
      if (f.endsWith("/package.json")) { if (depRe.test(read(f))) manifests.push(f); continue; }
      if (!/\.(ts|tsx|mts|js|mjs)$/.test(f) || TEST_PATH.test(f)) continue;
      const specs = [...read(f).matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\(\s*|^\s*import\s+)["'`]([^"'`]+)["'`]/gm)].map((m) => m[1]);
      if (specs.some((s) => hits(f, s))) sites.push(f);
    }
    const dockerfiles = files.filter((f) => /(^|\/)Dockerfile[^/]*$/.test(f) && new RegExp(`\\bCOPY\\s+${dir}\\b`).test(read(f)));
    const importers = uniqSorted([...sites, ...manifests].map((f) => unitOf(f)?.dir).filter(Boolean));
    return { package: pkg, path: dir, importers, import_sites: sites.sort(), declared_in: manifests.sort(), copied_by_dockerfiles: dockerfiles.sort() };
  });
}

// ------------------------------------------------------------------------------------------------ ADR fact checks
// Each ADR-006 Context item 1-7 re-stated as a predicate over the inventory, so drift between the ADR text and the
// repo shows up as holds=false instead of being carried forward into the catalogue.
const DOMAIN_APIS = ["dopams-api", "social-media-api", "forensic-api"];

function factChecks(inv) {
  const dup = (p) => inv.duplicates.find((d) => d.path === p);
  const authOf = (svc) => inv.auth_surfaces.filter((a) => a.service === svc);
  const kavachSession = authOf("kavach-api").filter((a) => a.file === "apps/kavach-api/src/auth/session.ts" || a.kind === "session-table");
  const domainAuth = DOMAIN_APIS.map((s) => authOf(s).find((a) => a.file === `apps/${s}/src/auth.ts`)).filter(Boolean);
  const uis = inv.services.filter((s) => s.kind === "ui");
  const launches = inv.app_registry.filter((a) => a.launch_url.startsWith("/domains/"));
  const dopamsPush = inv.http_calls.find((h) => h.env === "DOPAMS_API_URL" && h.file === "apps/forensic-api/src/services/dopams-sync.ts");
  const kafkaRows = inv.messaging.filter((m) => m.library === "kafkajs");
  // deployables that run Kafka code: backends owning kafkajs files, plus backends using library-owned kafkajs code
  const backendIds = new Set(inv.services.filter((s) => s.kind !== "external").map((s) => s.id));
  const kafkaRunners = uniqSorted(kafkaRows.flatMap((m) => (backendIds.has(m.owner) ? [m.owner] : m.used_by ?? [])));
  const scopeBy = (svc) => inv.scope_enforcement.filter((x) => x.service === svc);
  const scopeServices = uniqSorted(inv.scope_enforcement.map((x) => x.service));
  const scopeVariants = new Set(inv.scope_enforcement.map((x) => x.sha256)).size;
  const entityServices = (e) => uniqSorted(inv.core_entities.filter((x) => x.entity === e).map((x) => x.service));
  const plumbing = ["src/logger.ts", "src/redact.ts", "src/auth.ts"].map(dup);
  const diverged = ["src/migrate-runner.ts", "src/ai-signoff-registry.ts"].map(dup);
  const has3 = (d) => d && DOMAIN_APIS.every((s) => d.services.includes(s));
  const case360 = inv.fixture_reads.filter((r) => r.file === "apps/platform-api/src/services/case-projection.ts");
  const libImporters = inv.shared_libs.map((l) => ({ package: l.package, importers: l.importers }));
  const libApps = uniqSorted(inv.shared_libs.flatMap((l) => l.importers).filter((d) => d.startsWith("apps/") || d.startsWith("domains/")));
  return [
    {
      item: 1, claim: "KAVACH runs its own sessions; DOPAMS, Social Media and Forensic each keep an auth.ts; jurisdiction scope is enforced per app",
      holds: kavachSession.length > 0 && domainAuth.length === 3 && scopeServices.length >= 2,
      evidence: [
        ...kavachSession.map((a) => `${a.file}:${a.line} ${a.kind} ${a.detail}`),
        ...domainAuth.map((a) => `${a.file}:${a.line}`),
        `scope modules: ${scopeServices.map((s) => `${s}(${scopeBy(s).length})`).join(", ")}; distinct implementations: ${scopeVariants}`,
      ],
    },
    {
      item: 2, claim: "One UI per app; platform-web launches the other apps rather than hosting them",
      holds: uis.length >= 2 && launches.length > 0,
      evidence: [...uis.map((s) => `${s.path} (ui)`), ...launches.map((a) => `${a.file}:${a.line} ${a.app_id} -> ${a.launch_url}`)],
    },
    {
      item: 3, claim: "Forensic pushes to DOPAMS over HTTP via DOPAMS_API_URL; Kafka is used only inside KAVACH",
      holds: Boolean(dopamsPush) && kafkaRunners.length > 0 && kafkaRunners.every((o) => o === "kavach-api"),
      evidence: [
        ...(dopamsPush ? [`${dopamsPush.file}:${dopamsPush.line} ${dopamsPush.env}`] : []),
        `kafkajs code owners: ${uniqSorted(kafkaRows.map((m) => m.owner)).join(", ") || "none"}`,
        `deployables running kafkajs code: ${kafkaRunners.join(", ") || "none"}`,
      ],
    },
    {
      item: 4, claim: "Persons, phones, FIRs and evidence are modelled separately in several apps, with no shared identifier",
      holds: ["person", "evidence", "fir"].every((e) => entityServices(e).length >= 2) && inv.shared_identifiers.length === 0,
      evidence: [
        ...["person", "phone", "fir", "evidence", "case", "extracted_entity"].map((e) => `${e}: ${entityServices(e).join(", ") || "none"}`),
        `cross-app person/entity id columns in migrations: ${inv.shared_identifiers.length}`,
      ],
    },
    {
      item: 5, claim: "logger.ts, redact.ts, auth.ts byte-identical across the 3 domain APIs; migrate-runner.ts and ai-signoff-registry.ts diverged",
      holds: plumbing.every((d) => has3(d) && d.identical) && diverged.every((d) => has3(d) && !d.identical),
      // A path with no per-app copies left (moved into a shared package by ADR-006 Phase 1/3) is still evidence.
      evidence: ["src/logger.ts", "src/redact.ts", "src/auth.ts", "src/migrate-runner.ts", "src/ai-signoff-registry.ts"].map((p, i) => {
        const d = [...plumbing, ...diverged][i];
        return d ? `${d.path}: ${d.services.join(",")} identical=${d.identical} variants=${d.variants}` : `${p}: no per-app copies`;
      }),
    },
    {
      item: 6, claim: "Case360 reads fixtures/platform/cases.json, not the domain services",
      holds: case360.some((r) => r.fixture === "fixtures/platform/cases.json"),
      evidence: case360.map((r) => `${r.file}:${r.line} -> ${r.fixture}`),
    },
    {
      item: 7, claim: "packages/case-core and packages/evidence-core are compiled into several apps",
      holds: inv.shared_libs.length === 2 && libApps.length >= 2,
      evidence: [...libImporters.map((l) => `${l.package} importers: ${l.importers.join(", ") || "none"}`), `distinct importing apps: ${libApps.length}`],
    },
  ];
}

// ------------------------------------------------------------------------------------------------ assemble
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]));
  return v;
}

export function buildInventory(root = REPO_ROOT) {
  const files = listFiles(root);
  const read = makeReader(root);
  const { services, byDir } = discoverServices(files, read);
  const backends = services.filter((s) => s.kind !== "external" && isBackend(s)).map((s) => ({ ...s, files: byDir.get(s.path).files }));
  const appIds = new Set(services.filter((s) => s.kind !== "external").map((s) => s.id));
  const estateCode = (f) => backends.some((b) => f.startsWith(`${b.path}/`)) || f.startsWith("packages/");
  const dbScan = scanDatabases(files, read, appIds);

  const inv = {
    generator: "scripts/adr006-inventory.mjs",
    adr: ADR_PATH,
    context_map: CONTEXT_MAP,
    scope: {
      included: ["apps/*-api", "apps/platform-api", "apps/*-ui", "apps/platform-web", "apps/cctns-simulator", "domains/*", "services/*", "docker-compose.yml", "deploy/**", "packages/case-core", "packages/evidence-core", "packages/api-integrations/src/connectors", "ADR-006 Context table (external repos)"],
      excluded: [
        { path: "apps/api", reason: "PUDA workflow-engine API (citizen/officer product), not part of the policing estate" },
        { path: "apps/citizen", reason: "PUDA citizen UI, not part of the policing estate" },
        { path: "apps/officer", reason: "PUDA officer UI, not part of the policing estate" },
      ],
      test_paths_ignored: TEST_PATH.source,
    },
    services,
    auth_surfaces: backends.flatMap((s) => scanAuth(s, s.files, read)).sort(by("service", "kind", "file", "detail", "line")),
    databases: dbScan.databases.sort(by("service", "name", "source", "env")),
    database_servers: dbScan.servers.sort(by("source")),
    scope_enforcement: backends.flatMap((s) => scanScope(s, read)).sort(by("service", "file")),
    shared_identifiers: scanSharedIdentifiers(backends, read).sort(by("service", "file", "line")),
    http_calls: backends.flatMap((s) => scanHttpCalls(s, s.files, read)).sort(by("env", "file")),
    topics: scanTopics(files, read, estateCode).sort(by("topic", "file", "line")),
    messaging: scanMessaging(files, read, estateCode, backends).sort(by("owner", "file", "library")),
    duplicates: scanDuplicates(backends, read).sort(by("file_name", "path")),
    core_entities: scanEntities(backends, read).sort(by("entity", "service", "table", "file")),
    fixture_reads: scanFixtureReads(backends, read).sort(by("service", "file", "fixture")),
    app_registry: scanAppRegistry(files, read).sort(by("app_id")),
    shared_libs: scanSharedLibs(files, read).sort(by("package")),
  };
  inv.adr_fact_checks = factChecks(inv);
  return sortDeep(inv);
}

export const render = (inv) => `${JSON.stringify(inv, null, 2)}\n`;

function main(argv) {
  const out = render(buildInventory());
  if (argv.includes("--check")) {
    const file = path.join(REPO_ROOT, INVENTORY_PATH);
    const committed = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (committed === out) {
      console.log(`ok ${INVENTORY_PATH} matches generator output`);
      return 0;
    }
    console.error(`RED ${INVENTORY_PATH} differs from generator output; run: node scripts/adr006-inventory.mjs > ${INVENTORY_PATH}`);
    return 1;
  }
  process.stdout.write(out);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) process.exitCode = main(process.argv.slice(2));
