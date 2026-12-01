#!/usr/bin/env node
// Is a Consolidated BRD still current? (brd-generator Mode B, references/consolidation.md §9)
//
//   node scripts/brd/consolidation-status.mjs <subject-slug>   → CURRENT (exit 0) | STALE (1) | MISSING (2)
//   node scripts/brd/consolidation-status.mjs --all            → one line per consolidated subject
//
// STALE means the requirement inputs moved since the last consolidation: a ledger source was
// edited or deleted, or an inbox file for the subject was never folded in. Consumers
// (brd-coverage, test-case-generator, service-completeness) print this in their report header
// rather than silently auditing against an out-of-date requirement set.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const CONSOLIDATED = join(ROOT, "docs/requirements/consolidated");
const INBOX = join(ROOT, "docs/requirements/inbox");

const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function status(slug) {
  const dir = join(CONSOLIDATED, slug);
  const ledgerPath = join(dir, "source-ledger.yaml");
  if (!existsSync(ledgerPath)) return { slug, verdict: "MISSING", problems: [`no ${relative(ROOT, ledgerPath)}`] };

  // JSON_SCHEMA keeps dates as the strings written; the default schema turns 2026-09-22 into a
  // Date and prints it shifted into the local zone.
  const ledger = yaml.load(readFileSync(ledgerPath, "utf8"), { schema: yaml.JSON_SCHEMA }) ?? {};
  const sources = Array.isArray(ledger.sources) ? ledger.sources : [];
  const problems = [];

  for (const s of sources) {
    // Only included sources can make the document stale; excluded ones (agent reviews, plans)
    // change constantly and would raise a false STALE on every commit.
    if ((s.triage ?? "IN") !== "IN" || !s.path) continue;
    const abs = join(ROOT, s.path);
    if (!existsSync(abs)) { problems.push(`GONE     ${s.id} ${s.path}`); continue; }
    if (!s.sha256) { problems.push(`UNHASHED ${s.id} ${s.path}`); continue; }
    if (sha256(abs) !== s.sha256) problems.push(`CHANGED  ${s.id} ${s.path}`);
  }

  // Inbox files carry the subject slug in their name (YYYY-MM-DD__channel__<slug>__name.ext).
  const known = new Set(sources.map((s) => s.path));
  if (existsSync(INBOX)) {
    for (const f of readdirSync(INBOX)) {
      if (!f.includes(`__${slug}__`)) continue;
      const rel = relative(ROOT, join(INBOX, f));
      if (!known.has(rel)) problems.push(`NEW      ${rel}`);
    }
  }

  return {
    slug,
    verdict: problems.length ? "STALE" : "CURRENT",
    version: ledger.consolidation_version ?? "?",
    asOf: ledger.as_of ?? "?",
    problems,
  };
}

const arg = process.argv[2];
if (!arg) {
  console.error("usage: consolidation-status.mjs <subject-slug> | --all");
  process.exit(64);
}

const slugs = arg === "--all"
  ? (existsSync(CONSOLIDATED) ? readdirSync(CONSOLIDATED, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [])
  : [arg];

let worst = 0;
for (const slug of slugs) {
  const r = status(slug);
  const head = r.verdict === "MISSING" ? `${slug}: MISSING` : `${slug}: ${r.verdict} (v${r.version}, as of ${r.asOf})`;
  console.log(head);
  for (const p of r.problems) console.log(`  ${p}`);
  worst = Math.max(worst, r.verdict === "CURRENT" ? 0 : r.verdict === "STALE" ? 1 : 2);
}
if (arg === "--all" && slugs.length === 0) console.log("no consolidated subjects yet");
process.exit(worst);
