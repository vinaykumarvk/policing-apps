#!/usr/bin/env node
// brd-generator Mode B — the deterministic half of consolidation.
//
//   node scripts/brd/consolidate.mjs <subject-slug> [--version X.Y --note "why"] [--check]
//
// The model EXTRACTS: it writes claims.yaml (atomic, quoted, located claims) and source-ledger.yaml
// (sources, triage, dates). This script RESOLVES and RENDERS, so the same inputs always give the
// same document (<skills-dir>/brd-generator/references/consolidation.md §6, §8, §10):
//
//   resolution.yaml       generated — requirement ids (stable across runs) and per-claim statuses
//   BRD-CONSOLIDATED.md   generated — never hand-edit
//   CHANGELOG.md          an entry is prepended when --version is given
//
// --check runs resolution and the §8 checks without writing anything.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const args = process.argv.slice(2);
const slug = args[0];
if (!slug || slug.startsWith("--")) {
  console.error('usage: consolidate.mjs <subject-slug> [--version X.Y --note "..."] [--check]');
  process.exit(64);
}
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const CHECK_ONLY = args.includes("--check");
const VERSION = flag("--version");
const NOTE = flag("--note") ?? "";

const DIR = join(ROOT, "docs/requirements/consolidated", slug);
// JSON_SCHEMA: dates stay the strings that were written (see consolidation-status.mjs).
const load = (f) => yaml.load(readFileSync(join(DIR, f), "utf8"), { schema: yaml.JSON_SCHEMA });
const ledger = load("source-ledger.yaml");
const doc = load("claims.yaml");
const prior = existsSync(join(DIR, "resolution.yaml")) ? load("resolution.yaml") : { requirement_ids: {}, requirements: {} };

// ── Dates as windows ─────────────────────────────────────────────────────────────────────────
// "2026-08-16" is one day; "2026-08" is the whole month; `window: {lo, hi}` in the ledger narrows
// either (for example "September 2026, but analysed in a review dated 2026-09-04").
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
function windowOf(src) {
  const w = src.window ?? {};
  const d = String(src.effective_date ?? "");
  let lo, hi;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) lo = hi = d;
  else if (/^\d{4}-\d{2}$/.test(d)) {
    const [y, m] = d.split("-").map(Number);
    lo = `${d}-01`; hi = `${d}-${String(lastDay(y, m)).padStart(2, "0")}`;
  } else throw new Error(`source ${src.id}: effective_date "${d}" is neither YYYY-MM-DD nor YYYY-MM`);
  // `sequence` orders sources dated the same single day, where the ledger records the order the
  // documents themselves state (consolidation.md §4 "Same-day ordering"). Without one, a same-day
  // conflict stays OPEN (the weak-date rule).
  const seq = Number.isFinite(Number(src.sequence)) && src.sequence !== undefined ? Number(src.sequence) : undefined;
  return { lo: w.lo ?? lo, hi: w.hi ?? hi, label: d, basis: src.date_basis, seq };
}

const sources = new Map();
for (const s of ledger.sources ?? []) {
  if (s.triage !== "IN") continue;
  sources.set(s.id, { ...s, win: windowOf(s) });
}

// ── Claims → groups ──────────────────────────────────────────────────────────────────────────
const problems = [];
const claims = (doc.claims ?? []).map((c) => {
  const src = sources.get(c.src);
  if (!src) problems.push(`claim ${c.id}: source ${c.src} is not an IN source in the ledger`);
  for (const f of ["id", "src", "loc", "key", "kind", "text", "quote"]) if (c[f] == null) problems.push(`claim ${c.id ?? "?"}: missing ${f}`);
  return { ...c, scope: c.scope ?? "*", type: c.type ?? "BR", win: src?.win ?? { lo: "0000-00-00", hi: "0000-00-00" } };
});
const seen = new Set();
for (const c of claims) { if (seen.has(c.id)) problems.push(`duplicate claim id ${c.id}`); seen.add(c.id); }

const norm = (c) => (c.kind === "REMOVE" ? "__WITHDRAWN__" : String(c.value ?? c.text).trim().toLowerCase().replace(/\s+/g, " "));
const groupKey = (c) => `${c.key}|${c.scope}`;
const groups = new Map();
for (const c of claims) {
  if (!groups.has(groupKey(c))) groups.set(groupKey(c), []);
  groups.get(groupKey(c)).push(c);
}

// ── Resolution (consolidation.md §6) ────────────────────────────────────────────────────────
// a is definitely later than b: a later window, or the same single day with a higher recorded sequence.
const sameDay = (a, b) => a.win.lo === a.win.hi && b.win.lo === b.win.hi && a.win.lo === b.win.lo;
const later = (a, b) =>
  a.win.lo > b.win.hi || (sameDay(a, b) && a.win.seq !== undefined && b.win.seq !== undefined && a.win.seq > b.win.seq);
const claimStatus = {};
const requirements = [];

for (const [gk, members] of groups) {
  const suggestions = members.filter((c) => c.kind === "DIRECTIVE-QUESTION");
  const cands = members.filter((c) => c.kind !== "DIRECTIVE-QUESTION");
  for (const s of suggestions) claimStatus[s.id] = "PENDING-SUGGESTION";
  const first = cands[0] ?? suggestions[0];
  const req = { key: first.key, scope: first.scope, gk, fr: first.fr, type: first.type, flags: [], claims: members };

  if (cands.length === 0) { req.status = "PENDING-SUGGESTION"; req.winner = suggestions.at(-1); requirements.push(req); continue; }

  // R2 / R5: the latest set is every candidate that no other candidate is definitely later than.
  const latest = cands.filter((x) => !cands.some((y) => y !== x && later(y, x)));
  const values = new Set(latest.map(norm));
  if (values.size > 1) {
    req.status = "OPEN";
    req.open = latest;
    for (const c of cands) claimStatus[c.id] = latest.includes(c) ? "OPEN" : "SUPERSEDED-PENDING";
  } else {
    const winner = [...latest].sort((a, b) =>
      a.win.hi < b.win.hi ? 1 : a.win.hi > b.win.hi ? -1 : (b.win.seq ?? 0) - (a.win.seq ?? 0)
    )[0];
    req.winner = winner;
    req.status = winner.kind === "REMOVE" ? "WITHDRAWN" : "ACTIVE";
    for (const c of cands) {
      if (c === winner) claimStatus[c.id] = winner.kind === "REMOVE" ? "WITHDRAWN" : "ACTIVE";
      else if (norm(c) === norm(winner)) claimStatus[c.id] = "CORROBORATES";
      else { claimStatus[c.id] = "SUPERSEDED"; c.superseded_by = winner.id; }
    }
    // R6 legal guard: a business source may not silently override an earlier legal one.
    const wsrc = sources.get(winner.src);
    const legalLoser = cands.find((c) => claimStatus[c.id] === "SUPERSEDED" && sources.get(c.src)?.legal && !wsrc?.legal);
    if (legalLoser) { req.status = "OPEN-LEGAL"; req.open = [winner, legalLoser]; }
    // R8: a vision reading overriding a text reading gets a human check.
    if (winner.extraction === "vision" && cands.some((c) => claimStatus[c.id] === "SUPERSEDED" && c.extraction !== "vision")) req.flags.push("VERIFY-READING");
    // R3a: a source that declares itself a full replacement drops what only the replaced source said.
    for (const s of sources.values()) {
      const replaced = s.replaces ?? [];
      if (!replaced.length) continue;
      const onlyReplaced = cands.every((c) => replaced.includes(c.src));
      if (onlyReplaced && cands.every((c) => s.win.lo > c.win.hi)) req.status = "DROPPED-BY-REPLACEMENT";
    }
  }
  requirements.push(req);
}

// R9: a requirement that depends on a key whose winning claim is later than its own is stale.
// A key can resolve in several scopes; the dependency is the one in the dependant's own scope,
// else the unscoped one. Keying by `key` alone let whichever scope came last win, so a stale
// combined-route row could hide that the "*" row it shadowed had changed.
const byKeyScope = new Map(requirements.map((r) => [`${r.key}|${r.scope}`, r]));
const depOf = (d, scope) => byKeyScope.get(`${d}|${scope}`) ?? byKeyScope.get(`${d}|*`) ?? requirements.find((x) => x.key === d);
for (const r of requirements) {
  const deps = [...new Set(r.claims.flatMap((c) => c.depends_on ?? []))];
  for (const d of deps) {
    const dep = depOf(d, r.scope);
    if (!dep) { problems.push(`${r.key}: depends_on ${d}, which no claim sets`); continue; }
    const depWin = dep.winner ?? dep.open?.[0];
    const own = r.winner ?? r.open?.[0];
    if (depWin && own && depWin.win.lo > own.win.hi) r.flags.push(`STALE-DEPENDENCY on ${d}`);
  }
}

// ── Stable requirement ids (§6.1) ────────────────────────────────────────────────────────────
const PREFIX = doc.id_prefix ?? "REQ";
const ids = { ...(prior.requirement_ids ?? {}) };
const nextNo = {};
for (const id of Object.values(ids)) {
  const m = /-([A-Z]+)-(\d+)$/.exec(id);
  if (m) nextNo[m[1]] = Math.max(nextNo[m[1]] ?? 0, Number(m[2]));
}
const ordered = [...requirements].sort((a, b) => (a.gk < b.gk ? -1 : 1));
for (const r of ordered) {
  if (!ids[r.gk]) { nextNo[r.type] = (nextNo[r.type] ?? 0) + 1; ids[r.gk] = `${PREFIX}-${r.type}-${String(nextNo[r.type]).padStart(3, "0")}`; }
  r.id = ids[r.gk];
  r.rev = 1 + new Set(r.claims.filter((c) => claimStatus[c.id] === "SUPERSEDED").map(norm)).size;
}
for (const [gk, id] of Object.entries(prior.requirement_ids ?? {})) {
  if (!requirements.some((r) => r.gk === gk)) problems.push(`requirement ${id} (${gk}) existed in the previous version and has disappeared — withdraw it with a REMOVE claim instead`);
}

// ── §8 checks ────────────────────────────────────────────────────────────────────────────────
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
for (const s of ledger.sources ?? []) {
  // Excluded sources outside the repo carry `external` instead of a path; known-missing ones carry neither.
  if (!s.path) { if (s.triage === "IN" || (s.triage !== "KNOWN-MISSING" && !s.external)) problems.push(`source ${s.id}: no path`); continue; }
  const abs = join(ROOT, s.path);
  if (!existsSync(abs)) { problems.push(`source ${s.id}: ${s.path} does not exist`); continue; }
  if (s.triage === "IN") {
    if (!s.sha256) problems.push(`source ${s.id}: no sha256`);
    else if (sha(abs) !== s.sha256) problems.push(`source ${s.id}: sha256 does not match ${s.path}`);
    if (!claims.some((c) => c.src === s.id) && !s.no_claims_reason) problems.push(`source ${s.id}: IN but produced no claim and gives no reason`);
  }
  if (s.triage === "OUT-UNREADABLE") problems.push(`source ${s.id}: unreadable — the document cannot be fit for development`);
}
for (const c of claims) {
  if (c.superseded_by) {
    const w = claims.find((x) => x.id === c.superseded_by);
    if (w && !(w.win.hi >= c.win.lo)) problems.push(`claim ${c.id} superseded by ${w.id}, which is not later`);
  }
}

// ── Render ───────────────────────────────────────────────────────────────────────────────────
const count = (st) => requirements.filter((r) => r.status === st).length;
const srcLabel = (c) => { const s = sources.get(c.src); return `‹${c.src} ${c.loc} · ${s?.win.label ?? "?"}›`; };
const quoteShort = (q) => { const t = String(q).replace(/\s+/g, " ").trim(); return t.length > 160 ? `${t.slice(0, 157)}…` : t; };

function provenance(r) {
  const parts = [];
  if (r.winner) parts.push(srcLabel(r.winner));
  const corr = r.claims.filter((c) => claimStatus[c.id] === "CORROBORATES");
  if (corr.length) parts.push(`also ${corr.map(srcLabel).join(", ")}`);
  const sup = r.claims.filter((c) => claimStatus[c.id] === "SUPERSEDED");
  for (const c of sup) parts.push(`supersedes ${srcLabel(c)}: "${quoteShort(c.quote)}"`);
  return parts.join(" · ");
}
function line(r) {
  const tag = r.status === "ACTIVE" ? "" : ` **[${r.status}]**`;
  const flags = r.flags.length ? ` ⚑ ${r.flags.join("; ")}` : "";
  if (r.status === "OPEN" || r.status === "OPEN-LEGAL") {
    const opts = r.open.map((c) => `${srcLabel(c)} "${c.text}"`).join(" **vs** ");
    return `- **${r.id}**${tag} — undecided between: ${opts}${flags}`;
  }
  const text = r.status === "WITHDRAWN" ? `~~${r.claims.find((c) => c.kind !== "REMOVE")?.text ?? r.key}~~ — withdrawn` : r.winner.text;
  return `- **${r.id}**${r.rev > 1 ? ` rev ${r.rev}` : ""}${tag} — ${text}${flags}\n  ${provenance(r)}`;
}

const TYPE_TITLES = { AC: "Acceptance criteria", BR: "Business rules", EC: "Edge cases", FH: "Failure handling", UI: "UI behaviour", NFR: "Non-functional", NOTE: "Notes" };
const SECTION_OF = { scope: "s2", role: "s3", data: "s5", ui: "s7", integration: "s8", nfr: "s9", sla: "s9", workflow: "s10", status: "s10", notify: "s11", report: "s12", migration: "s13" };
const live = requirements.filter((r) => r.status !== "PENDING-SUGGESTION");
const inSection = (sec) => live.filter((r) => !r.fr && SECTION_OF[r.key.split(".")[0]] === sec).sort((a, b) => (a.id < b.id ? -1 : 1));
const block = (rs) => (rs.length ? rs.map(line).join("\n") : "_No source requirement._");

const inSources = [...sources.values()].sort((a, b) => (a.win.lo < b.win.lo ? -1 : 1));
const excluded = (ledger.sources ?? []).filter((s) => s.triage !== "IN");
const unreadable = excluded.filter((s) => s.triage === "OUT-UNREADABLE").length;
const openShare = (count("OPEN") + count("OPEN-LEGAL")) / Math.max(1, live.length);
const fit = unreadable === 0 && openShare <= 0.1;
const latestDate = inSources.reduce((m, s) => (s.win.hi > m ? s.win.hi : m), "");
const version = VERSION ?? ledger.consolidation_version ?? "0.0";
const asOf = ledger.as_of ?? new Date().toISOString().slice(0, 10);

let md = `# ${doc.title} — Consolidated BRD

> Generated by \`scripts/brd/consolidate.mjs ${slug}\` from \`claims.yaml\` and \`source-ledger.yaml\`. **Do not edit.** To change a requirement, add a source to \`docs/requirements/inbox/\` and re-consolidate. Method: \`<skills-dir>/brd-generator/references/consolidation.md\`.

| | |
|---|---|
| Subject | \`${slug}\` |
| Consolidation version | ${version} |
| As of | ${asOf} (latest source date: ${latestDate}) |
| Sources included / considered | ${inSources.length} / ${(ledger.sources ?? []).length} |
| Claims extracted | ${claims.length} |
| Requirements | ${count("ACTIVE")} ACTIVE · ${count("WITHDRAWN")} WITHDRAWN · ${count("DROPPED-BY-REPLACEMENT")} DROPPED |
| Open items | ${count("OPEN")} OPEN · ${count("OPEN-LEGAL")} OPEN-LEGAL · ${requirements.filter((r) => r.flags.some((f) => f.startsWith("STALE"))).length} STALE-DEPENDENCY · ${count("PENDING-SUGGESTION")} pending suggestions |
| Unreadable sources | ${unreadable} |
| Fit for development | ${fit ? "YES, except the ids listed in §C.1 and §C.2" : `NO — ${unreadable ? "unreadable sources" : `${Math.round(openShare * 100)}% of requirements are undecided`}`} |

**Reading a requirement line.** \`**PRM-BR-004** rev 2 — text\` is followed by its provenance: the source that states it now ‹source · locator · date›, any sources that say the same thing, and each earlier value it **supersedes**, quoted. \`rev\` counts how many different values the requirement has had. A requirement with no marker is ACTIVE; anything else is marked.

## 1. Purpose and scope

${block(inSection("s2"))}

## 2. Scope boundaries

_Merged into §1: the sources state scope and purpose together._

## 3. User roles and permissions

${block(inSection("s3"))}

## 4. Shared foundation

_No source requirement._ The platform conventions in \`docs/architecture.md\` and \`docs/contracts/_baseline/\` govern.

## 5. Data model

${block(inSection("s5"))}

## 6. Functional requirements
`;
for (const [fr, meta] of Object.entries(doc.frs ?? {})) {
  const rs = live.filter((r) => r.fr === fr);
  md += `\n### ${fr}: ${meta.title}\n\n`;
  if (meta.summary) md += `${meta.summary}\n\n`;
  if (!rs.length) { md += "_No source requirement._\n"; continue; }
  for (const t of Object.keys(TYPE_TITLES)) {
    const sub = rs.filter((r) => r.type === t).sort((a, b) => (a.id < b.id ? -1 : 1));
    if (sub.length) md += `**${TYPE_TITLES[t]}**\n\n${sub.map(line).join("\n")}\n\n`;
  }
}
for (const r of live) if (r.fr && !(doc.frs ?? {})[r.fr]) problems.push(`requirement ${r.id}: fr ${r.fr} is not declared in claims.yaml frs`);

md += `
## 7. User interface requirements

${block(inSection("s7"))}

## 8. API and integration requirements

${block(inSection("s8"))}

## 9. Non-functional requirements and service standards

${block(inSection("s9"))}

## 10. Workflow and states

${block(inSection("s10"))}

## 11. Notifications

${block(inSection("s11"))}

## 12. Reporting and analytics

${block(inSection("s12"))}

## 13. Migration and launch

${block(inSection("s13"))}

## 14. Traceability

| FR | Requirements | Sources |
|---|---|---|
${Object.keys(doc.frs ?? {}).map((fr) => {
  const rs = live.filter((r) => r.fr === fr);
  const srcs = [...new Set(rs.flatMap((r) => r.claims.map((c) => c.src)))].sort();
  return `| ${fr} | ${rs.map((r) => r.id).sort().join(", ") || "—"} | ${srcs.join(", ") || "—"} |`;
}).join("\n")}

## 15. Glossary

${(doc.glossary ?? []).length ? doc.glossary.map((g) => `- **${g.term}** — ${g.meaning}`).join("\n") : "_No source requirement._"}

---

# Appendix C — Consolidation record

## C.1 Open items (decide before building these)

${[...requirements].filter((r) => r.status === "OPEN" || r.status === "OPEN-LEGAL").map((r) => `${line(r)}\n  _Question:_ ${r.claims.find((c) => c.question)?.question ?? "which of these stands?"}`).join("\n") || "_None._"}

## C.2 Stale dependencies and readings to verify

${requirements.filter((r) => r.flags.length).map((r) => `- **${r.id}** — ${r.flags.join("; ")}`).join("\n") || "_None._"}

## C.3 Pending suggestions (not requirements until answered)

${requirements.filter((r) => r.status === "PENDING-SUGGESTION").map((r) => `- **${r.id}** — ${r.winner.text}\n  ${srcLabel(r.winner)}`).join("\n") || "_None._"}

## C.4 Source gaps

${(doc.source_gaps ?? []).map((g) => `- ${g}`).join("\n") || "_None recorded._"}

## C.5 Supersession register

| Requirement | Was | Source | Now | Source |
|---|---|---|---|---|
${requirements.flatMap((r) => r.claims.filter((c) => claimStatus[c.id] === "SUPERSEDED").map((c) => {
  const w = claims.find((x) => x.id === c.superseded_by);
  return `| ${r.id} | ${quoteShort(c.text)} | ${srcLabel(c)} | ${w ? quoteShort(w.kind === "REMOVE" ? "(withdrawn)" : w.text) : "undecided"} | ${w ? srcLabel(w) : "—"} |`;
})).join("\n")}

## C.6 Sources

**Included**, in date order:

| Id | Date (basis) | Channel | Path | Claims |
|---|---|---|---|---|
${inSources.map((s) => `| ${s.id} | ${s.win.label}${s.window ? ` [${s.win.lo}…${s.win.hi}]` : ""} (${s.date_basis}) | ${s.channel} | \`${s.path}\` | ${claims.filter((c) => c.src === s.id).length} |`).join("\n")}

**Considered and excluded**:

| Id | Triage | Path | Reason |
|---|---|---|---|
${excluded.map((s) => `| ${s.id} | ${s.triage} | ${s.path ? `\`${s.path}\`` : "—"} | ${s.reason ?? ""} |`).join("\n")}
`;

// ── Output ───────────────────────────────────────────────────────────────────────────────────
const resolution = {
  subject: slug,
  generated_by: "scripts/brd/consolidate.mjs",
  requirement_ids: Object.fromEntries(Object.entries(ids).sort()),
  requirements: Object.fromEntries(ordered.map((r) => [r.id, { key: r.key, scope: r.scope, status: r.status, rev: r.rev, winner: r.winner?.id ?? null, flags: r.flags }])),
  claims: Object.fromEntries(claims.map((c) => [c.id, { status: claimStatus[c.id], superseded_by: c.superseded_by ?? null }])),
};

console.log(`${slug}: ${claims.length} claims from ${inSources.length} sources → ${requirements.length} requirements`);
console.log(`  ACTIVE ${count("ACTIVE")} · WITHDRAWN ${count("WITHDRAWN")} · OPEN ${count("OPEN")} · OPEN-LEGAL ${count("OPEN-LEGAL")} · PENDING ${count("PENDING-SUGGESTION")} · SUPERSEDED claims ${Object.values(claimStatus).filter((s) => s === "SUPERSEDED").length}`);
if (problems.length) { console.log(`§8 checks: ${problems.length} problem(s)`); for (const p of problems) console.log(`  ✗ ${p}`); }
else console.log("§8 checks: all mechanical checks pass (the 5-claim spot check is manual)");

// The manual spot check (§8, last box): print five ACTIVE winners, picked reproducibly, with their quotes.
const actives = requirements.filter((r) => r.status === "ACTIVE");
const pick = [...actives].sort((a, b) => (createHash("md5").update(a.id).digest("hex") < createHash("md5").update(b.id).digest("hex") ? -1 : 1)).slice(0, 5);
console.log("Spot check — compare each text with its quote and the source:");
for (const r of pick) console.log(`  ${r.id} [${r.winner.src} ${r.winner.loc}]\n    text:  ${r.winner.text}\n    quote: ${quoteShort(r.winner.quote)}`);

if (CHECK_ONLY) process.exit(problems.length ? 1 : 0);

writeFileSync(join(DIR, "resolution.yaml"), `# GENERATED by scripts/brd/consolidate.mjs — do not edit.\n${yaml.dump(resolution, { lineWidth: 120 })}`);
writeFileSync(join(DIR, "BRD-CONSOLIDATED.md"), md);

if (VERSION) {
  const priorReqs = prior.requirements ?? {};
  const changes = [];
  for (const r of ordered) {
    const p = priorReqs[r.id];
    if (!p) changes.push(`- ${r.id} — new (${r.status})`);
    else if (p.status !== r.status || p.rev !== r.rev || p.winner !== (r.winner?.id ?? null)) changes.push(`- ${r.id} — ${p.status} rev ${p.rev} → ${r.status} rev ${r.rev}`);
  }
  const clPath = join(DIR, "CHANGELOG.md");
  const old = existsSync(clPath) ? readFileSync(clPath, "utf8").replace(/^# .*\n+/, "") : "";
  const entry = `## ${VERSION} — ${asOf}\n\n${NOTE}\n\n${claims.length} claims, ${inSources.length} sources. ${changes.length} requirement(s) changed:\n\n${changes.slice(0, 400).join("\n")}\n`;
  writeFileSync(clPath, `# Changelog — ${doc.title} consolidated BRD\n\n${entry}\n${old}`);
}
process.exit(problems.length ? 1 : 0);
