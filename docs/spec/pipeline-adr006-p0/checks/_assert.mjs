#!/usr/bin/env node
// Independent oracle assertions for the ADR-006 Phase 0 pipeline.
// Run by checks/p0-*.sh (by the DRIVER, outside the model). Phase agents must not edit this file:
// checks/p0-*.sh verify its hash against checks/oracle.sha256 before using it.
// Usage: node docs/spec/pipeline-adr006-p0/checks/_assert.mjs <p0-01|p0-02|p0-03|p0-04|p0-05|p0-06>
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CAT = "packages/api-integrations/src/platform-catalogue";
const P0 = "docs/spec/adr006-p0";
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m) => (cond ? ok(m) : red(m));
const abs = (p) => path.join(ROOT, p);
const readJson = (p) => {
  try { return JSON.parse(readFileSync(abs(p), "utf8")); } catch (e) { red(`cannot read JSON ${p}: ${e.message}`); return null; }
};
const newAjv = () => { const a = new Ajv2020({ strict: true, allErrors: true }); addFormats(a); return a; };
function compile(schemaPath) {
  const s = readJson(schemaPath);
  if (!s) return null;
  try { return newAjv().compile(s); } catch (e) { red(`schema does not compile (strict): ${schemaPath}: ${e.message}`); return null; }
}
function validate(schemaPath, dataPath) {
  const v = compile(schemaPath); const d = readJson(dataPath);
  if (!v || d === null) return null;
  check(v(d), `${dataPath} validates against ${schemaPath}${v.errors ? " " + JSON.stringify(v.errors.slice(0, 2)) : ""}`);
  return d;
}
const sha256 = (p) => createHash("sha256").update(readFileSync(abs(p))).digest("hex");

const EXPECTED_SERVICES = {
  "identity-postings": "platform", "audit-ledger": "platform", "ai-gateway": "platform", notifications: "platform", "documents-ocr": "platform",
  "case-fir": "core", "entity-registry": "core", evidence: "core", search: "core",
  dopams: "domain", "social-media": "domain", forensic: "domain", kavach: "domain", iqw: "domain", knowledge: "domain",
  "read-models": "read",
};
const EXPECTED_TOPICS = ["cctns.fir.v1", "entity.resolved.v1", "entity.linked.v1", "evidence.registered.v1", "evidence.custody.v1",
  "forensic.finding.v1", "social.post.flagged.v1", "alert.raised.v1", "audit.event.v1"];
const CF_IDS = ["CF-TOKEN", "CF-NO-LOCAL-LOGIN", "CF-SCOPE", "CF-HEALTH", "CF-TRACE", "CF-EVENT-ENVELOPE", "CF-AUDIT", "CF-NO-CROSS-DB"];
const IN_PLATFORM_BACKEND = /^(apps\/[^/]+-api|apps\/platform-api|domains\/.+)$/;
const refsOf = (svc) => [].concat(svc?.origin?.ref ?? [], svc?.origin?.refs ?? []);

function p001() {
  const inv = validate(`${P0}/inventory.schema.json`, `${P0}/inventory.json`);
  if (!inv) return;
  const raw = readFileSync(abs(`${P0}/inventory.json`), "utf8");
  check(!/\/Users\/|\/home\/|[A-Z]:\\\\/.test(raw), "no absolute paths in inventory");
  check(!/"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw), "no timestamps in inventory");
  const s = inv.services ?? [];
  check(s.some((x) => x.path === "apps/platform-api"), "services include apps/platform-api");
  for (const a of ["dopams-api", "social-media-api", "forensic-api", "kavach-api"]) check(s.some((x) => x.path === `apps/${a}`), `services include apps/${a}`);
  check(s.some((x) => x.kind === "external" && /compliant-parser/.test(JSON.stringify(x))), "IQW external repo recorded");
  check(s.some((x) => x.kind === "external" && /Generic-RAG-app/.test(JSON.stringify(x))), "Knowledge external repo recorded");
  check((inv.http_calls ?? []).some((h) => h.env === "DOPAMS_API_URL" && h.file === "apps/forensic-api/src/services/dopams-sync.ts"), "DOPAMS_API_URL push detected in dopams-sync.ts");
  check((inv.topics ?? []).some((t) => t.topic === "cctns.fir.v1"), "topic cctns.fir.v1 detected");
  const dup = (n) => (inv.duplicates ?? []).find((d) => d.file_name === n);
  const three = ["dopams-api", "social-media-api", "forensic-api"];
  for (const n of ["logger.ts", "redact.ts", "auth.ts"]) { const d = dup(n); check(d && d.identical === true && three.every((x) => d.services.includes(x)), `${n} identical across 3 domain APIs`); }
  for (const n of ["migrate-runner.ts", "ai-signoff-registry.ts"]) { const d = dup(n); check(d && d.identical === false && three.every((x) => d.services.includes(x)), `${n} recorded as diverged`); }
  check((inv.auth_surfaces ?? []).some((a) => a.service === "kavach-api"), "kavach-api auth surface recorded");
  const libs = (inv.shared_libs ?? []).map((l) => l.package);
  check(libs.some((p) => /case-core/.test(p)) && libs.some((p) => /evidence-core/.test(p)), "shared domain libs case-core and evidence-core recorded");
}

function p002() {
  const doc = validate(`${CAT}/schemas/services.schema.json`, `${CAT}/services.json`);
  if (!doc) return;
  const svcs = doc.services ?? [];
  const ids = svcs.map((s) => s.id);
  check(new Set(ids).size === ids.length, "service ids unique");
  check(ids.length === 16 && Object.keys(EXPECTED_SERVICES).every((i) => ids.includes(i)), `exactly the 16 ADR ids (got ${ids.length})`);
  for (const s of svcs) if (EXPECTED_SERVICES[s.id]) check(s.tier === EXPECTED_SERVICES[s.id], `${s.id} tier ${EXPECTED_SERVICES[s.id]}`);
  const units = new Set(svcs.map((s) => s.deployable_unit));
  check(units.size >= 8 && units.size <= 12, `deployable units between 8 and 12 (got ${units.size})`);
  const owner = new Map();
  for (const s of svcs) for (const e of s.owns ?? []) { if (owner.has(e)) red(`entity ${e} owned by ${owner.get(e)} and ${s.id}`); owner.set(e, s.id); }
  check(owner.size >= 10, `at least 10 owned entities (got ${owner.size})`);
  for (const e of ["person", "fir", "evidence", "user", "posting", "audit_event"]) check(owner.has(e), `entity ${e} has an owner`);
  for (const s of svcs) {
    if (s.origin?.kind === "repo-path") for (const r of refsOf(s)) check(existsSync(abs(r)), `${s.id} origin ${r} exists`);
  }
  for (const i of ["iqw", "knowledge"]) { const s = svcs.find((x) => x.id === i); check(s?.origin?.kind === "external-repo" && s?.language === "python", `${i} is external-repo python`); }
  const inv = readJson(`${P0}/inventory.json`);
  const allRefs = new Set(svcs.flatMap(refsOf));
  const excluded = new Set((doc.excluded ?? []).map((e) => e.path));
  for (const x of inv?.services ?? []) {
    if (x.kind === "external" || !IN_PLATFORM_BACKEND.test(x.path ?? "")) continue;
    check(allRefs.has(x.path) || excluded.has(x.path), `inventory backend ${x.path} mapped or explicitly excluded`);
  }
  for (const e of doc.excluded ?? []) check(typeof e.reason === "string" && e.reason.length >= 10, `excluded ${e.path} has a reason`);
}

function p003() {
  const doc = validate(`${CAT}/schemas/events.schema.json`, `${CAT}/events.json`);
  const services = readJson(`${CAT}/services.json`);
  if (!doc || !services) return;
  const sids = new Set(services.services.map((s) => s.id));
  const env = compile(`${CAT}/schemas/platform.event-envelope.v1.json`);
  const topics = doc.topics ?? [];
  const names = topics.map((t) => t.topic);
  check(EXPECTED_TOPICS.every((t) => names.includes(t)), "all 9 ADR topics present");
  check(new Set(names).size === names.length, "topic names unique");
  const byName = Object.fromEntries(topics.map((t) => [t.topic, t]));
  for (const t of topics) {
    check(/^[a-z]+(\.[a-z_]+)+\.v[0-9]+$/.test(t.topic), `${t.topic} name format`);
    check(t.dlq === `${t.topic}.dlq`, `${t.topic} dlq naming`);
    for (const p of [...(t.producers ?? []), ...(t.consumers ?? [])]) check(sids.has(p), `${t.topic} binding ${p} is a catalogue service`);
    check((t.producers ?? []).length > 0 && (t.consumers ?? []).length > 0, `${t.topic} has producers and consumers`);
  }
  const has = (t, k, ids) => ids.every((i) => (byName[t]?.[k] ?? []).includes(i));
  check(has("cctns.fir.v1", "producers", ["case-fir"]) && has("cctns.fir.v1", "consumers", ["kavach"]), "cctns.fir.v1 case-fir -> kavach");
  check(has("forensic.finding.v1", "producers", ["forensic"]) && has("forensic.finding.v1", "consumers", ["dopams"]), "forensic.finding.v1 forensic -> dopams");
  check(has("alert.raised.v1", "producers", ["dopams", "social-media", "forensic", "kavach", "iqw", "knowledge"]), "alert.raised.v1 producible by every domain");
  check(has("audit.event.v1", "producers", [...sids].filter((i) => i !== "read-models" && i !== "audit-ledger")), "audit.event.v1 producible by every service");
  const fir = byName["cctns.fir.v1"];
  check(fir?.envelope === "legacy" && fir?.migrate_in_phase === 4, "cctns.fir.v1 marked legacy, migrates in phase 4");
  const firRef = fir?.schema_ref ? path.normalize(path.join(CAT, fir.schema_ref)) : "";
  check(firRef === "packages/api-integrations/src/connectors/schemas/cctns.fir.v1.json", `cctns.fir.v1 references existing schema (${firRef})`);
  const allCatFiles = (d) => readdirSync(abs(d), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? allCatFiles(`${d}/${e.name}`) : [`${d}/${e.name}`]);
  check(!allCatFiles(CAT).some((f) => /cctns\.fir\.v1(\.dlq)?\.json$/.test(f)), "no copy of the cctns schema inside platform-catalogue");
  if (!env) return;
  for (const t of topics.filter((x) => x.envelope !== "legacy")) {
    const tv = t.schema_ref ? compile(path.normalize(path.join(CAT, t.schema_ref))) : null;
    check(!!tv, `${t.topic} payload schema compiles`);
    const vp = `${CAT}/examples/${t.topic}.valid.json`, ip = `${CAT}/examples/${t.topic}.invalid.json`;
    const good = existsSync(abs(vp)) ? readJson(vp) : null, bad = existsSync(abs(ip)) ? readJson(ip) : null;
    check(good && env(good) && tv && tv(good.data) && good.schema === t.topic, `${t.topic} valid example passes envelope + payload`);
    check(bad && !(env(bad) && tv && tv(bad.data)), `${t.topic} invalid example is rejected`);
    if (good) for (const k of ["correlation_id", "scope", "actor", "event_key", "producer"]) {
      const m = structuredClone(good); delete m[k];
      check(!env(m), `${t.topic} envelope rejects missing ${k}`);
    }
  }
}

function p004() {
  const conf = validate(`${CAT}/schemas/conformance.schema.json`, `${CAT}/conformance.json`);
  const services = readJson(`${CAT}/services.json`);
  const base = readJson(`${P0}/conformance-baseline.json`);
  if (!conf || !services || !base) return;
  const reqs = conf.requirements ?? [];
  const rids = reqs.map((r) => r.id);
  check(CF_IDS.every((i) => rids.includes(i)) && new Set(rids).size === rids.length, "all 8 CF requirement ids, unique");
  for (const r of reqs) check(Number.isInteger(r.hard_gate_phase) && r.hard_gate_phase >= 1 && r.hard_gate_phase <= 7 && r.detection, `${r.id} has detection and hard_gate_phase 1..7`);
  const sids = new Set(services.services.map((s) => s.id));
  const rows = base.services ?? [];
  for (const row of rows) {
    check(sids.has(row.service_id), `baseline row ${row.service_id} is a catalogue service`);
    for (const [k, v] of Object.entries(row.results ?? {})) check(rids.includes(k) && ["pass", "fail", "n/a", "unknown"].includes(v), `${row.service_id} ${k}=${v} valid`);
  }
  for (const s of services.services.filter((x) => x.origin?.kind === "repo-path" && refsOf(x).some((r) => /^apps\/[^/]+-api$|^apps\/platform-api$/.test(r))))
    check(rows.some((r) => r.service_id === s.id), `baseline covers in-repo backend ${s.id}`);
  const res = (id, cf) => rows.find((r) => r.service_id === id)?.results?.[cf];
  check(res("kavach", "CF-NO-LOCAL-LOGIN") === "fail", "known fact: kavach fails CF-NO-LOCAL-LOGIN");
  check(res("identity-postings", "CF-TOKEN") === "pass", "known fact: identity-postings passes CF-TOKEN");
  check(!/\/Users\/|"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(readFileSync(abs(`${P0}/conformance-baseline.json`), "utf8")), "baseline has no absolute paths or timestamps");
}

function p005() {
  const lock = readJson(`${CAT}/catalogue.lock.json`);
  if (lock) {
    check(typeof lock.catalogue_version === "string" && lock.catalogue_version.length > 0, "lock has catalogue_version");
    for (const f of ["services.json", "events.json", "conformance.json", "http-allowlist.json"]) check(lock.files?.[f] === sha256(`${CAT}/${f}`), `lock hash matches ${f}`);
  }
  const al = readJson(`${CAT}/http-allowlist.json`);
  const entries = Array.isArray(al) ? al : al?.entries ?? [];
  const e = (n) => entries.find((x) => x.env === n);
  check(e("DOPAMS_API_URL")?.kind === "service-to-service" && e("DOPAMS_API_URL")?.expires_in_phase === 4, "DOPAMS_API_URL allowlisted until phase 4");
  for (const n of ["NIDAAN_API_URL", "OPENAI_BASE_URL"]) check(e(n)?.kind === "external", `${n} allowlisted as external`);
}

function p006() {
  const adrPath = "docs/adr/006-unified-police-platform-microservices.md";
  const adr = readFileSync(abs(adrPath), "utf8");
  check(/^\*\*Status\*\*: Accepted\b/m.test(adr), "ADR-006 status Accepted");
  check(/^\*\*Deciders\*\*:.*2026-12-07/m.test(adr), "Deciders line cites the 2026-12-07 operator instruction");
  check(/^## Catalogues/m.test(adr), "ADR has a Catalogues section");
  const links = [...adr.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]).filter((l) => !/^[a-z]+:/.test(l));
  for (const l of links) check(existsSync(path.join(path.dirname(abs(adrPath)), l)), `ADR link resolves: ${l}`);
  for (const f of ["services.json", "events.json", "conformance.json"]) check(links.some((l) => l.endsWith(`platform-catalogue/${f}`)), `ADR links ${f}`);
  const services = readJson(`${CAT}/services.json`);
  const units = new Set((services?.services ?? []).map((s) => s.deployable_unit)).size;
  check(new RegExp(`\\b${units} deployable units\\b`).test(adr), `ADR states "${units} deployable units"`);
  const readme = readFileSync(abs("docs/adr/README.md"), "utf8");
  check(/^\|\s*\[006\].*\|\s*Accepted\s*\|/m.test(readme), "ADR index row 006 Accepted");
  const dr = existsSync(abs(`${P0}/decision-record.md`)) ? readFileSync(abs(`${P0}/decision-record.md`), "utf8") : "";
  check(dr.length >= 1200, "decision-record.md exists (>=1200 bytes)");
  const base = readJson(`${P0}/conformance-baseline.json`);
  const failing = new Set((base?.services ?? []).flatMap((r) => Object.entries(r.results ?? {}).filter(([, v]) => v === "fail").map(([k]) => k)));
  for (const cf of failing) check(dr.includes(cf), `decision record carries gap ${cf}`);
  const man = readJson(`${P0}/manifest.json`);
  const lock = readJson(`${CAT}/catalogue.lock.json`);
  check(man && lock && man.catalogue_version === lock.catalogue_version, "manifest catalogue_version equals lock");
  for (const id of ["P0-01", "P0-02", "P0-03", "P0-04", "P0-05"]) check(JSON.stringify(man?.phases ?? man ?? {}).includes(id), `manifest records ${id}`);
}

const phase = process.argv[2];
const fns = { "p0-01": p001, "p0-02": p002, "p0-03": p003, "p0-04": p004, "p0-05": p005, "p0-06": p006 };
if (!fns[phase]) { console.error(`unknown phase ${phase}`); process.exit(2); }
try { fns[phase](); } catch (e) { red(`oracle error: ${e.stack || e.message}`); }
process.exit(fail);
