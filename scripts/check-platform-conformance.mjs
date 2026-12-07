#!/usr/bin/env node
// ADR-006 Phase 0 / P0-04: platform conformance report and baseline.
//
//   node scripts/check-platform-conformance.mjs                    human report; exits 0 whatever the gaps (REPORT mode)
//   node scripts/check-platform-conformance.mjs --baseline         baseline JSON to stdout (2-space indent, trailing newline)
//   node scripts/check-platform-conformance.mjs --baseline --check exit 0 when docs/spec/adr006-p0/conformance-baseline.json
//                                                                  equals fresh output, else 1
//   --root <dir>                                                   scan <dir> instead of the repo root (fixture trees)
//
// Exit codes: 0 report/baseline produced (conformance gaps never change the exit code in Phase 0); 1 --check mismatch;
// 2 the tool's own input errors (missing/invalid conformance.json, services.json, events.json, bad regex, bad args).
//
// Every decision comes from the declarative rules in packages/api-integrations/src/platform-catalogue/conformance.json
// evaluated against the files on disk; this script holds no per-service verdicts. Output is deterministic: repo-relative
// paths, no timestamps, object keys sorted, arrays sorted.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const SCRIPT = fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(SCRIPT), "..");
export const CAT = "packages/api-integrations/src/platform-catalogue";
export const CONFORMANCE_PATH = `${CAT}/conformance.json`;
export const SCHEMA_PATH = `${CAT}/schemas/conformance.schema.json`;
export const BASELINE_PATH = "docs/spec/adr006-p0/conformance-baseline.json";
export const RESULTS = ["pass", "fail", "n/a", "unknown"];
const MAX_EVIDENCE = 5;

export class InputError extends Error {}

// ---------------------------------------------------------------- inputs
function readJson(root, rel) {
  const p = path.join(root, rel);
  if (!existsSync(p)) throw new InputError(`missing input file ${rel}`);
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new InputError(`invalid JSON in ${rel}: ${e.message}`);
  }
}

function compileRegex(source, flags, where) {
  try {
    return new RegExp(source, `g${flags ?? ""}`);
  } catch (e) {
    throw new InputError(`invalid regex at ${where}: ${e.message}`);
  }
}

/** Loads and validates every input; throws InputError on anything the tool itself cannot work with. */
export function loadInputs(root) {
  const conf = readJson(root, CONFORMANCE_PATH);
  const schema = readJson(root, SCHEMA_PATH);
  const services = readJson(root, `${CAT}/services.json`);
  const events = readJson(root, `${CAT}/events.json`);
  let validate;
  try {
    validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
  } catch (e) {
    throw new InputError(`${SCHEMA_PATH} does not compile: ${e.message}`);
  }
  if (!validate(conf)) throw new InputError(`${CONFORMANCE_PATH} is invalid: ${JSON.stringify(validate.errors.slice(0, 3))}`);
  if (!Array.isArray(services?.services)) throw new InputError("services.json has no services[]");
  if (!Array.isArray(events?.topics)) throw new InputError("events.json has no topics[]");

  const sids = new Set(services.services.map((s) => s.id));
  const topics = new Set(events.topics.map((t) => t.topic));
  const ids = conf.requirements.map((r) => r.id);
  if (new Set(ids).size !== ids.length) throw new InputError("duplicate requirement id in conformance.json");
  for (const [role, members] of Object.entries(conf.roles))
    for (const m of members) if (!sids.has(m)) throw new InputError(`roles.${role}: ${m} is not a services.json id`);
  for (const [prefix, owner] of Object.entries(conf.database_env_owners))
    if (!sids.has(owner)) throw new InputError(`database_env_owners.${prefix}: ${owner} is not a services.json id`);

  // Compile every regex and resolve every reference once, so a bad contract fails before any service is scanned.
  const compiled = new Map();
  const visit = (cond, where, stack) => {
    const [kind, arg] = Object.entries(cond)[0];
    if (kind === "ref") {
      if (!conf.named_conditions[arg]) throw new InputError(`${where}: unknown named condition ${arg}`);
      if (stack.includes(arg)) throw new InputError(`${where}: named condition cycle ${[...stack, arg].join(" -> ")}`);
      visit(conf.named_conditions[arg], `named_conditions.${arg}`, [...stack, arg]);
    } else if (kind === "source_matches") {
      compiled.set(arg, { re: compileRegex(arg.pattern, arg.flags, where), files: compileRegex(arg.files ?? "^src/", "", `${where}.files`) });
    } else if (kind === "repo_file_matches") {
      compiled.set(arg, { re: compileRegex(arg.pattern, "", where) });
    } else if (kind === "has_role") {
      if (!conf.roles[arg]) throw new InputError(`${where}: unknown role ${arg}`);
    } else if (kind === "event_producer_of") {
      if (arg !== "*" && !topics.has(arg)) throw new InputError(`${where}: unknown topic ${arg}`);
    } else if (kind === "all_of" || kind === "any_of") {
      arg.forEach((c, i) => visit(c, `${where}.${kind}[${i}]`, stack));
    } else if (kind === "not") {
      visit(arg, `${where}.not`, stack);
    }
  };
  for (const [name, cond] of Object.entries(conf.named_conditions)) visit(cond, `named_conditions.${name}`, [name]);
  for (const r of conf.requirements) {
    if (r.detection.not_applicable_when) visit(r.detection.not_applicable_when, `${r.id}.not_applicable_when`, []);
    r.detection.rules.forEach((rule, i) => visit(rule.when, `${r.id}.rules[${i}]`, []));
  }
  const scan = {
    backend: compileRegex(conf.scan.backend_dir_pattern, "", "scan.backend_dir_pattern"),
    exclude: compileRegex(conf.scan.exclude_pattern, "", "scan.exclude_pattern"),
  };
  return { conf, services, events, compiled, scan };
}

// ---------------------------------------------------------------- file scanning
const posix = (p) => p.split(path.sep).join("/");
const test = (re, s) => { re.lastIndex = 0; return re.test(s); };

function walk(absDir) {
  const out = [];
  for (const e of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(absDir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Files of one backend directory: [{rel (service-relative), repoRel, text}] sorted by path. */
function backendFiles(root, backendDir, ctx) {
  const { conf } = ctx;
  const files = [];
  for (const inc of conf.scan.include_dirs) {
    const abs = path.join(root, backendDir, inc);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    for (const f of walk(abs)) {
      const rel = posix(path.relative(path.join(root, backendDir), f));
      if (!conf.scan.extensions.includes(path.extname(f))) continue;
      if (test(ctx.scan.exclude, rel)) continue;
      files.push({ rel, repoRel: `${backendDir}/${rel}`, text: readFileSync(f, "utf8") });
    }
  }
  return files.sort((a, b) => (a.repoRel < b.repoRel ? -1 : a.repoRel > b.repoRel ? 1 : 0));
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

// ---------------------------------------------------------------- condition evaluation
/** Returns {ok, evidence[]} — evidence are "path:line" (or catalogue pointers) supporting ok. */
function evaluate(cond, svc, ctx) {
  const [kind, arg] = Object.entries(cond)[0];
  switch (kind) {
    case "ref":
      return evaluate(ctx.conf.named_conditions[arg], svc, ctx);
    case "source_matches": {
      const { re, files } = ctx.compiled.get(arg);
      const evidence = [];
      for (const f of svc.files) {
        if (!test(files, f.rel)) continue;
        re.lastIndex = 0;
        const m = re.exec(f.text);
        if (m) evidence.push(`${f.repoRel}:${lineOf(f.text, m.index)}`);
      }
      return { ok: evidence.length > 0, evidence };
    }
    case "repo_file_matches": {
      const abs = path.join(ctx.root, arg.file);
      if (!existsSync(abs)) return { ok: false, evidence: [] };
      const text = readFileSync(abs, "utf8");
      const { re } = ctx.compiled.get(arg);
      re.lastIndex = 0;
      const m = re.exec(text);
      return m ? { ok: true, evidence: [`${arg.file}:${lineOf(text, m.index)}`] } : { ok: false, evidence: [] };
    }
    case "has_role": {
      const ok = ctx.conf.roles[arg].includes(svc.id);
      return { ok, evidence: ok ? [`${CONFORMANCE_PATH} roles.${arg}`] : [] };
    }
    case "event_producer_of": {
      const hits = ctx.events.topics.filter((t) => (arg === "*" || t.topic === arg) && (t.producers ?? []).includes(svc.id)).map((t) => t.topic);
      return { ok: hits.length > 0, evidence: hits.length ? [`${CAT}/events.json producers of ${hits.sort().join(", ")}`] : [] };
    }
    case "database_env": {
      const owners = Object.entries(ctx.conf.database_env_owners).sort((a, b) => b[0].length - a[0].length);
      const own = [], foreign = [];
      for (const f of svc.files) {
        if (!f.rel.startsWith("src/")) continue;
        for (const m of f.text.matchAll(/\b([A-Z][A-Z0-9_]*_)?DATABASE_URL\b/g)) {
          const name = m[0];
          const owner = owners.find(([prefix]) => name.startsWith(prefix))?.[1];
          if (!owner) continue; // bare / unowned DATABASE_URL never decides
          (owner === svc.id ? own : foreign).push(`${f.repoRel}:${lineOf(f.text, m.index)} ${name} (owner ${owner})`);
        }
      }
      if (arg === "foreign") return { ok: foreign.length > 0, evidence: foreign };
      return { ok: own.length > 0 && foreign.length === 0, evidence: own };
    }
    case "all_of": {
      const parts = arg.map((c) => evaluate(c, svc, ctx));
      const ok = parts.every((p) => p.ok);
      return { ok, evidence: ok ? parts.flatMap((p) => p.evidence) : [] };
    }
    case "any_of": {
      const parts = arg.map((c) => evaluate(c, svc, ctx)).filter((p) => p.ok);
      return { ok: parts.length > 0, evidence: parts.flatMap((p) => p.evidence) };
    }
    case "not":
      return { ok: !evaluate(arg, svc, ctx).ok, evidence: [] };
    default:
      throw new InputError(`unknown condition kind ${kind}`);
  }
}

const tidy = (evidence) => [...new Set(evidence)].sort().slice(0, MAX_EVIDENCE);

function assess(req, svc, ctx) {
  const { tiers, languages } = req.applies_to;
  if (!tiers.includes(svc.tier)) return { result: "n/a", reason: `Tier ${svc.tier} is outside applies_to.tiers.`, evidence: [] };
  if (!languages.includes(svc.language)) return { result: "n/a", reason: `Language ${svc.language} is outside applies_to.languages.`, evidence: [] };
  const d = req.detection;
  if (d.not_applicable_when) {
    const na = evaluate(d.not_applicable_when, svc, ctx);
    if (na.ok) return { result: "n/a", reason: "not_applicable_when holds.", evidence: tidy(na.evidence) };
  }
  for (const rule of d.rules) {
    const r = evaluate(rule.when, svc, ctx);
    if (r.ok) return { result: rule.result, reason: rule.reason, evidence: tidy(r.evidence) };
  }
  return { result: d.otherwise.result, reason: d.otherwise.reason, evidence: [] };
}

// ---------------------------------------------------------------- baseline
const refsOf = (s) => [].concat(s.origin?.ref ?? [], s.origin?.refs ?? []);

export function buildBaseline(root = REPO_ROOT) {
  const ctx = { ...loadInputs(root), root };
  const reqs = ctx.conf.requirements;
  const rows = [];
  const notAssessed = [];
  for (const s of [...ctx.services.services].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (s.origin?.kind === "external-repo") {
      const results = {}, details = {};
      for (const r of reqs) {
        const applies = r.applies_to.tiers.includes(s.tier) && r.applies_to.languages.includes(s.language);
        results[r.id] = applies ? ctx.conf.external_contract.baseline_result : "n/a";
        details[r.id] = { evidence: [], reason: applies ? `External repository: ${r.external_obligation}` : "Outside applies_to." };
      }
      rows.push({ service_id: s.id, path: `external-repo:${s.origin.ref}`, kind: "external", results, details });
      continue;
    }
    const dirs = refsOf(s).filter((r) => test(ctx.scan.backend, r) && existsSync(path.join(root, r)) && statSync(path.join(root, r)).isDirectory());
    if (dirs.length === 0) {
      const why = s.origin?.kind === "new"
        ? `New service with no code yet (introduced in phase ${s.introduced_in_phase}).`
        : `No deployable backend directory among its origins (${refsOf(s).join(", ")}); assessed once it becomes a service (phase ${s.introduced_in_phase}).`;
      notAssessed.push({ service_id: s.id, reason: why });
      continue;
    }
    const svc = { id: s.id, tier: s.tier, language: s.language, files: dirs.flatMap((d) => backendFiles(root, d, ctx)) };
    const results = {}, details = {};
    for (const r of reqs) {
      const a = assess(r, svc, ctx);
      results[r.id] = a.result;
      details[r.id] = { evidence: a.evidence, reason: a.reason };
    }
    rows.push({ service_id: s.id, path: dirs.join(","), kind: "in-repo", results, details });
  }
  const summary = {};
  for (const r of reqs) {
    summary[r.id] = Object.fromEntries(RESULTS.map((v) => [v, rows.filter((row) => row.results[r.id] === v).length]));
    summary[r.id].hard_gate_phase = r.hard_gate_phase;
  }
  return {
    baseline: "adr006.conformance-baseline",
    conformance: CONFORMANCE_PATH,
    generated_by: "node scripts/check-platform-conformance.mjs --baseline",
    mode: "report",
    not_assessed: notAssessed,
    services: rows,
    summary,
  };
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
export const render = (baseline) => `${JSON.stringify(sortKeys(baseline), null, 2)}\n`;

export function renderReport(b) {
  const ids = Object.keys(b.summary);
  const lines = ["ADR-006 platform conformance (REPORT mode — Phase 0 records gaps, it does not fail on them)", ""];
  const w = Math.max(...b.services.map((r) => r.service_id.length), 10);
  lines.push(`${"service".padEnd(w)}  ${ids.map((i) => i.padEnd(18)).join("")}`);
  for (const r of b.services) lines.push(`${r.service_id.padEnd(w)}  ${ids.map((i) => r.results[i].padEnd(18)).join("")}`);
  lines.push("", "Hard gate phase: " + ids.map((i) => `${i}=${b.summary[i].hard_gate_phase}`).join(", "), "");
  for (const r of b.services)
    for (const i of ids)
      if (r.results[i] === "fail") lines.push(`FAIL ${r.service_id} ${i}: ${r.details[i].reason}${r.details[i].evidence.length ? ` [${r.details[i].evidence.join("; ")}]` : ""}`);
  if (b.not_assessed.length) lines.push("", "Not assessed (no deployable backend in this repo yet):", ...b.not_assessed.map((n) => `  ${n.service_id}: ${n.reason}`));
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- CLI
export function main(argv) {
  let root = REPO_ROOT, baseline = false, check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--baseline") baseline = true;
    else if (a === "--check") check = true;
    else if (a === "--root" && argv[i + 1]) root = path.resolve(argv[++i]);
    else throw new InputError(`unknown argument ${a}`);
  }
  if (check && !baseline) throw new InputError("--check requires --baseline");
  const b = buildBaseline(root);
  if (!baseline) return { code: 0, out: renderReport(b) };
  const out = render(b);
  if (!check) return { code: 0, out };
  const committed = path.join(root, BASELINE_PATH);
  const same = existsSync(committed) && readFileSync(committed, "utf8") === out;
  return { code: same ? 0 : 1, out: "", err: same ? "" : `${BASELINE_PATH} is stale; regenerate with --baseline\n` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  try {
    const { code, out, err } = main(process.argv.slice(2));
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`check-platform-conformance: ${e instanceof InputError ? "input error" : "error"}: ${e.message}\n`);
    process.exitCode = 2;
  }
}
