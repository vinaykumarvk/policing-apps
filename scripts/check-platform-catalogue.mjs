#!/usr/bin/env node
// ADR-006 Phase 0 / P0-05: freeze guardrail. The platform catalogues are binding; CI fails when code drifts from them.
//
//   node scripts/check-platform-catalogue.mjs [--root <dir>]          scan <dir> (default: repo root); exit 1 on drift
//   node scripts/check-platform-catalogue.mjs --write-lock <version>  rewrite catalogue.lock.json under <version>;
//                                                                     refused (LOCK_NO_BUMP) when a locked file changed
//                                                                     but <version> equals the locked catalogue_version
//
// Rules (each failure is printed as `FAIL <REASON_CODE> <path[:line]> <detail>` on stderr):
//   UNREGISTERED_BACKEND  a backend dir (apps/*-api, apps/platform-api, domains/*/api, domains/*-api) is neither an
//                         origin ref/refs of a service in services.json (or below one) nor listed in services.json excluded[]
//   UNKNOWN_TOPIC         a *_TOPIC constant, or a kafka topic literal (`topic: "a.b.v1"`, `topics: [...]`,
//                         `original_topic: "..."`) in apps|packages|domains/**/src is not a topic of events.json; the
//                         DLQ topics are derived from events.json (`<topic>.dlq` / the declared dlq field)
//   UNLISTED_HTTP_ENV     (D-P4-5) a *_URL environment read in apps|packages|domains/**/src (outside tests, mocks and
//                         fixtures) is not an http-allowlist.json entry whose used_by lists the reading file, or a
//                         directory prefix ending in "/" that contains it. Read forms: process.env.X, env.X,
//                         process.env["X"], env["X"], destructuring from process.env / env, and config helpers such as
//                         optUrl(env, "X") / need("X") (HTTP_ENV_HELPERS). Not HTTP egress, so excluded: *DATABASE_URL,
//                         *JWKS_URL, *REDIS_URL, VITE_* (browser bundles) and PLATFORM_LOGIN_URL (a browser redirect).
//   ALLOWLIST_STALE       an allowlist used_by entry no longer matches any file that reads that entry's env
//   ALLOWLIST_EXPIRED     an allowlist entry's expires_in_phase <= the allowlist's current_phase (the exemption ran out)
//   LOCK_STALE            sha256 of services.json, events.json, conformance.json or http-allowlist.json differs from
//                         catalogue.lock.json, or the lock lists a different file set: bump catalogue_version and re-lock
//   LOCK_NO_BUMP          (--write-lock only) hashes changed but the version was not bumped
// Exit codes: 0 clean; 1 drift (reason codes above); 2 the tool's own input errors (unreadable/invalid catalogue, bad args).
//
// No dependencies beyond node: it is run against scratch trees via --root. Output is deterministic: repo-relative
// paths, sorted problems, no timestamps.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SCRIPT), "..");
export const CAT = "packages/api-integrations/src/platform-catalogue";
export const LOCK_PATH = `${CAT}/catalogue.lock.json`;
export const ALLOWLIST_PATH = `${CAT}/http-allowlist.json`;
export const LOCKED_FILES = ["conformance.json", "events.json", "http-allowlist.json", "services.json"];
export const REASONS = ["ALLOWLIST_EXPIRED", "ALLOWLIST_STALE", "LOCK_NO_BUMP", "LOCK_STALE", "UNKNOWN_TOPIC", "UNLISTED_HTTP_ENV", "UNREGISTERED_BACKEND"];
const SCAN_TOPS = ["apps", "packages", "domains"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git", ".turbo", ".next", "out"]);
const SRC_EXT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

export class InputError extends Error {}

const toPosix = (p) => p.split(path.sep).join("/");
const lineOf = (text, idx) => text.slice(0, idx).split("\n").length;

function readJson(root, rel) {
  const p = path.join(root, rel);
  if (!existsSync(p)) throw new InputError(`missing ${rel}`);
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new InputError(`invalid JSON ${rel}: ${e.message}`);
  }
}

export const sha256File = (root, rel) => createHash("sha256").update(readFileSync(path.join(root, rel))).digest("hex");

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
const subdirs = (p) => (isDir(p) ? readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);

/** Backend dirs per the P0-05 rule, repo-relative and sorted. */
export function backendDirs(root) {
  const out = [];
  for (const d of subdirs(path.join(root, "apps"))) if (/-api$/.test(d) || d === "platform-api") out.push(`apps/${d}`);
  for (const d of subdirs(path.join(root, "domains"))) {
    if (/-api$/.test(d)) out.push(`domains/${d}`);
    if (isDir(path.join(root, "domains", d, "api"))) out.push(`domains/${d}/api`);
  }
  return [...new Set(out)].sort();
}

/** Every source file under a `src` directory below apps/, packages/, domains/ (repo-relative, sorted). */
export function sourceFiles(root) {
  const out = [];
  const walk = (abs, inSrc) => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(abs, e.name);
      if (e.isDirectory()) walk(p, inSrc || e.name === "src");
      else if (inSrc && e.isFile() && SRC_EXT.test(e.name)) out.push(toPosix(path.relative(root, p)));
    }
  };
  for (const top of SCAN_TOPS) walk(path.join(root, top), false);
  return out.sort();
}

const TOPIC_CONST = /\b([A-Z][A-Z0-9_]*_TOPIC)\b\s*(?::[^=;\n]+)?=\s*(['"`])([^'"`\n]*)\2/g;
const TOPIC_KEY = /\b(?:topic|original_topic)\s*:\s*(['"`])([^'"`\n]*)\1/g;
const TOPICS_ARRAY = /\btopics\s*:\s*\[([^\]]*)\]/g;
const STRING_LIT = /(['"`])([^'"`\n]*)\1/g;
const KAFKA_LIKE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/; // dotted lowercase: a kafka topic name, not prose
// D-P4-5 URL env reads. `env` covers process.env and any `env` parameter or alias (config(env = process.env)).
const ENV_ACCESS = /\benv\??\.([A-Za-z_][A-Za-z0-9_]*)|\benv(?:\?\.)?\[\s*(['"`])([A-Za-z_][A-Za-z0-9_]*)\2\s*\]/g;
const ENV_DESTRUCT = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:process\.)?env\b/g;
// Config helpers that read an env var by name: helper("X") or helper(env, "X") (first argument any identifier path).
export const HTTP_ENV_HELPERS = [
  "optUrl", "reqUrl", "needUrl", "envUrl", "urlEnv",
  "need", "opt", "req", "optional", "required", "requireEnv", "mustEnv", "readEnv", "getEnv", "envOr", "envVar",
];
const ENV_HELPER = new RegExp(`\\b(${HTTP_ENV_HELPERS.join("|")})\\s*\\(\\s*(?:[A-Za-z_$][\\w$.]*\\s*,\\s*)?(['"\`])([A-Za-z_][A-Za-z0-9_]*)\\2`, "g");
const URL_ENV = /^[A-Z][A-Z0-9_]*_URL$/;
/** D-P4-5: an env name that is HTTP egress (a *_URL that is not a database, JWKS, Redis, browser-bundle or login-redirect URL). */
export const isHttpEnv = (name) =>
  URL_ENV.test(name) && !/DATABASE_URL$/.test(name) && !/JWKS_URL$/.test(name) && !/REDIS_URL$/.test(name) && !/^VITE_/.test(name) && name !== "PLATFORM_LOGIN_URL";
// Tests, mocks and fixtures under src/ stub env freely; they are not runtime egress.
const NOT_RUNTIME_DIR = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|fixtures)\//;
const NOT_RUNTIME_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
export const isRuntimeSource = (rel) => !NOT_RUNTIME_DIR.test(rel) && !NOT_RUNTIME_FILE.test(rel);
/** used_by match: an exact file path, or a directory prefix ending in "/" that contains the file. */
export const usedByCovers = (usedBy, rel) => (usedBy.endsWith("/") ? rel.startsWith(usedBy) : rel === usedBy);
// Allowlist kinds. external: egress outside the platform. service-to-service: temporary event-first exemption (expires).
// Amendment 1.3.0 (ADR-006 Phase 4): delegated-command = a user's command executed one hop on the user's behalf with an
// on-behalf-of token (ADR D5 note); identity = calls to the token issuer; intra-domain = a service's own sidecar.
export const ALLOWLIST_KINDS = ["external", "service-to-service", "delegated-command", "identity", "intra-domain"];

/** Topic literals and HTTP *_URL env reads (D-P4-5) in one file's text. */
export function scanText(text) {
  const topics = [];
  const envs = [];
  let m;
  for (TOPIC_CONST.lastIndex = 0; (m = TOPIC_CONST.exec(text)); ) {
    if (!m[3].includes("${")) topics.push({ value: m[3], line: lineOf(text, m.index), via: m[1] });
  }
  for (TOPIC_KEY.lastIndex = 0; (m = TOPIC_KEY.exec(text)); ) {
    if (KAFKA_LIKE.test(m[2])) topics.push({ value: m[2], line: lineOf(text, m.index), via: "topic literal" });
  }
  for (TOPICS_ARRAY.lastIndex = 0; (m = TOPICS_ARRAY.exec(text)); ) {
    let s;
    for (STRING_LIT.lastIndex = 0; (s = STRING_LIT.exec(m[1])); ) {
      if (KAFKA_LIKE.test(s[2])) topics.push({ value: s[2], line: lineOf(text, m.index), via: "topics literal" });
    }
  }
  for (ENV_ACCESS.lastIndex = 0; (m = ENV_ACCESS.exec(text)); ) {
    const name = m[1] ?? m[3];
    if (isHttpEnv(name)) envs.push({ name, line: lineOf(text, m.index), via: m[1] ? `env.${name}` : `env["${name}"]` });
  }
  for (ENV_DESTRUCT.lastIndex = 0; (m = ENV_DESTRUCT.exec(text)); ) {
    for (const part of m[1].split(",")) {
      const name = part.split(/[:=]/)[0].trim();
      if (isHttpEnv(name)) envs.push({ name, line: lineOf(text, m.index), via: `{ ${name} } = env` });
    }
  }
  for (ENV_HELPER.lastIndex = 0; (m = ENV_HELPER.exec(text)); ) {
    if (isHttpEnv(m[3])) envs.push({ name: m[3], line: lineOf(text, m.index), via: `${m[1]}("${m[3]}")` });
  }
  envs.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  return { topics, envs };
}

function loadCatalogue(root) {
  const services = readJson(root, `${CAT}/services.json`);
  const events = readJson(root, `${CAT}/events.json`);
  const allowlist = readJson(root, ALLOWLIST_PATH);
  if (!Array.isArray(services.services)) throw new InputError(`${CAT}/services.json has no services[]`);
  if (!Array.isArray(events.topics)) throw new InputError(`${CAT}/events.json has no topics[]`);
  if (!Array.isArray(allowlist.entries)) throw new InputError(`${ALLOWLIST_PATH} has no entries[]`);
  if (!Number.isInteger(allowlist.current_phase)) throw new InputError(`${ALLOWLIST_PATH} has no integer current_phase`);
  for (const e of allowlist.entries) {
    if (typeof e.env !== "string" || !ALLOWLIST_KINDS.includes(e.kind)) {
      throw new InputError(`${ALLOWLIST_PATH}: entry ${JSON.stringify(e)} needs env and kind ${ALLOWLIST_KINDS.join("|")}`);
    }
    if (e.kind === "delegated-command" && !(typeof e.guard === "string" && e.guard.length >= 10)) {
      throw new InputError(`${ALLOWLIST_PATH}: delegated-command entry ${e.env} needs a guard (on-behalf-of token, one hop, timeout)`);
    }
    if (!Array.isArray(e.used_by) || e.used_by.length === 0 || !e.used_by.every((u) => typeof u === "string" && u.length > 0)) {
      throw new InputError(`${ALLOWLIST_PATH}: entry ${e.env} needs used_by[] (reading files, or directory prefixes ending in "/")`);
    }
    if (e.kind === "service-to-service" && !Number.isInteger(e.expires_in_phase)) {
      throw new InputError(`${ALLOWLIST_PATH}: service-to-service entry ${e.env} needs integer expires_in_phase`);
    }
  }
  return { services, events, allowlist };
}

/** The lock content the catalogue files on disk would produce under `version`. */
export function buildLock(root, version) {
  const files = {};
  for (const f of LOCKED_FILES) {
    if (!existsSync(path.join(root, CAT, f))) throw new InputError(`missing ${CAT}/${f}`);
    files[f] = sha256File(root, `${CAT}/${f}`);
  }
  return { catalogue_version: version, files };
}
export const renderLock = (lock) => `${JSON.stringify(lock, null, 2)}\n`;

function checkLock(root) {
  const problems = [];
  const lock = readJson(root, LOCK_PATH);
  if (typeof lock.catalogue_version !== "string" || !lock.catalogue_version) {
    throw new InputError(`${LOCK_PATH} has no catalogue_version`);
  }
  const fresh = buildLock(root, lock.catalogue_version).files;
  const locked = lock.files ?? {};
  for (const f of [...new Set([...LOCKED_FILES, ...Object.keys(locked)])].sort()) {
    if (!(f in fresh)) problems.push({ code: "LOCK_STALE", where: LOCK_PATH, detail: `locks ${f}, which is not a catalogue file (${LOCKED_FILES.join(", ")})` });
    else if (locked[f] !== fresh[f]) {
      problems.push({
        code: "LOCK_STALE",
        where: `${CAT}/${f}`,
        detail: `sha256 ${fresh[f].slice(0, 12)}… != locked ${String(locked[f] ?? "<absent>").slice(0, 12)}… under catalogue_version ${lock.catalogue_version}; bump the version: node scripts/check-platform-catalogue.mjs --write-lock <new-version>`,
      });
    }
  }
  return problems;
}

/** All drift problems for the tree at `root`, sorted. Throws InputError on unusable catalogue input. */
export function checkTree(root) {
  const { services, events, allowlist } = loadCatalogue(root);
  const problems = [];

  const refs = services.services.flatMap((s) => [].concat(s.origin?.ref ?? [], s.origin?.refs ?? []));
  const excluded = (services.excluded ?? []).map((e) => e.path);
  const covered = (dir) => excluded.includes(dir) || refs.some((r) => r === dir || dir.startsWith(`${r}/`));
  const backends = backendDirs(root);
  for (const dir of backends) {
    if (!covered(dir)) problems.push({ code: "UNREGISTERED_BACKEND", where: dir, detail: `not an origin ref of any service in ${CAT}/services.json and not in excluded[]` });
  }

  const known = new Set();
  for (const t of events.topics) {
    known.add(t.topic);
    known.add(t.dlq ?? `${t.topic}.dlq`);
  }
  const allowed = new Map(allowlist.entries.map((e) => [e.env, e]));
  const files = sourceFiles(root);
  let topicRefs = 0;
  let envRefs = 0;
  const readers = new Map(); // env name -> Set(reading file)
  for (const rel of files) {
    const { topics, envs } = scanText(readFileSync(path.join(root, rel), "utf8"));
    topicRefs += topics.length;
    for (const t of topics) {
      if (!known.has(t.value)) problems.push({ code: "UNKNOWN_TOPIC", where: `${rel}:${t.line}`, detail: `${t.via} "${t.value}" is not a topic (or derived DLQ) in ${CAT}/events.json` });
    }
    if (!isRuntimeSource(rel)) continue;
    envRefs += envs.length;
    for (const e of envs) {
      if (!readers.has(e.name)) readers.set(e.name, new Set());
      readers.get(e.name).add(rel);
      const entry = allowed.get(e.name);
      if (!entry) {
        problems.push({ code: "UNLISTED_HTTP_ENV", where: `${rel}:${e.line}`, detail: `${e.via}: ${e.name} is not in ${ALLOWLIST_PATH}` });
      } else if (!entry.used_by.some((u) => usedByCovers(u, rel))) {
        problems.push({
          code: "UNLISTED_HTTP_ENV",
          where: `${rel}:${e.line}`,
          detail: `${e.via}: ${e.name} (${entry.kind}) may only be read by its used_by [${entry.used_by.join(", ")}] in ${ALLOWLIST_PATH}; move the read there`,
        });
      }
    }
  }
  for (const e of allowlist.entries) {
    for (const u of e.used_by) {
      if (![...(readers.get(e.env) ?? [])].some((rel) => usedByCovers(u, rel))) {
        problems.push({ code: "ALLOWLIST_STALE", where: ALLOWLIST_PATH, detail: `${e.env} used_by ${u} no longer reads ${e.env}; drop it in a catalogue amendment` });
      }
    }
  }
  for (const e of allowlist.entries) {
    if (Number.isInteger(e.expires_in_phase) && e.expires_in_phase <= allowlist.current_phase) {
      problems.push({ code: "ALLOWLIST_EXPIRED", where: ALLOWLIST_PATH, detail: `${e.env} (${e.kind}) expired in phase ${e.expires_in_phase}; current_phase is ${allowlist.current_phase}` });
    }
  }

  problems.push(...checkLock(root));
  problems.sort((a, b) => a.code.localeCompare(b.code) || a.where.localeCompare(b.where) || a.detail.localeCompare(b.detail));
  return { problems, stats: { backends: backends.length, files: files.length, topicRefs, envRefs, topics: events.topics.length, allowlisted: allowlist.entries.length } };
}

export function parseArgs(argv) {
  const opts = { root: REPO_ROOT, writeLock: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" || a === "--write-lock") {
      const v = argv[++i];
      if (!v) throw new InputError(`${a} needs a value`);
      if (a === "--root") opts.root = path.resolve(v);
      else opts.writeLock = v;
    } else throw new InputError(`unknown argument ${a}`);
  }
  return opts;
}

function writeLock(root, version) {
  const lockAbs = path.join(root, LOCK_PATH);
  const next = buildLock(root, version);
  if (existsSync(lockAbs)) {
    const cur = readJson(root, LOCK_PATH);
    const changed = LOCKED_FILES.some((f) => cur.files?.[f] !== next.files[f]);
    if (changed && cur.catalogue_version === version) {
      console.error(`FAIL LOCK_NO_BUMP ${LOCK_PATH} catalogue files changed; --write-lock needs a version other than ${version}`);
      return 1;
    }
  }
  writeFileSync(lockAbs, renderLock(next));
  console.log(`check-platform-catalogue: wrote ${LOCK_PATH} (catalogue_version ${version})`);
  return 0;
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.writeLock) return writeLock(opts.root, opts.writeLock);
    const { problems, stats } = checkTree(opts.root);
    if (problems.length) {
      for (const p of problems) console.error(`FAIL ${p.code} ${p.where} ${p.detail}`);
      console.error(`check-platform-catalogue: ${problems.length} problem(s)`);
      return 1;
    }
    console.log(
      `check-platform-catalogue: OK — ${stats.backends} backend dirs registered; ${stats.topicRefs} topic refs in ${stats.files} source files match ${stats.topics} catalogue topics; ` +
        `${stats.envRefs} HTTP *_URL env reads allowlisted with matching used_by (${stats.allowlisted} entries); lock matches ${LOCKED_FILES.length} files`,
    );
    return 0;
  } catch (e) {
    if (e instanceof InputError) {
      console.error(`check-platform-catalogue: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) process.exitCode = main();
