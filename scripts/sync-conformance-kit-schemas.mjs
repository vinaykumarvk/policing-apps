#!/usr/bin/env node
// ADR-006 D-P6-1 / R-P6-5: copies the platform catalogue's envelope and topic schemas byte for byte into
// tools/platform-conformance-kit/schemas/, writes schemas/database-env.json from conformance.json and
// schemas/SOURCES.sha256 (<sha256>  <catalogue-relative path>). Run after a catalogue amendment, then bump the kit VERSION
// and re-vendor (scripts/vendor-conformance-kit.mjs). `--check` only reports drift (exit 1).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CAT = join(ROOT, "packages/api-integrations/src/platform-catalogue");
const KIT = join(ROOT, "tools/platform-conformance-kit");
const check = process.argv.includes("--check");

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const topics = readdirSync(join(CAT, "schemas/topics")).filter((f) => f.endsWith(".json")).sort();
const copies = ["schemas/platform.event-envelope.v1.json", ...topics.map((f) => `schemas/topics/${f}`)];
const conformance = JSON.parse(readFileSync(join(CAT, "conformance.json"), "utf8"));
const dbEnv = `${JSON.stringify({ owners: conformance.database_env_owners, external: conformance.database_env_external }, null, 2)}\n`;
const sources = `${["conformance.json", ...copies].map((rel) => `${sha(join(CAT, rel))}  ${rel}`).join("\n")}\n`;

const drift = [];
for (const rel of copies) {
  const dst = join(KIT, rel);
  if (!existsSync(dst) || sha(dst) !== sha(join(CAT, rel))) drift.push(rel);
}
const kitTopics = existsSync(join(KIT, "schemas/topics")) ? readdirSync(join(KIT, "schemas/topics")) : [];
for (const f of kitTopics) if (!topics.includes(f)) drift.push(`schemas/topics/${f} (stale)`);
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
if (read(join(KIT, "schemas/database-env.json")) !== dbEnv) drift.push("schemas/database-env.json");
if (read(join(KIT, "schemas/SOURCES.sha256")) !== sources) drift.push("schemas/SOURCES.sha256");

if (check) {
  if (drift.length) {
    console.error(`conformance kit schemas drift from the catalogue: ${drift.join(", ")}`);
    process.exit(1);
  }
  console.log("conformance kit schemas match the catalogue");
  process.exit(0);
}
mkdirSync(join(KIT, "schemas/topics"), { recursive: true });
for (const f of kitTopics) if (!topics.includes(f)) rmSync(join(KIT, "schemas/topics", f));
for (const rel of copies) copyFileSync(join(CAT, rel), join(KIT, rel));
writeFileSync(join(KIT, "schemas/database-env.json"), dbEnv);
writeFileSync(join(KIT, "schemas/SOURCES.sha256"), sources);
console.log(`synced ${copies.length} schemas${drift.length ? ` (changed: ${drift.join(", ")})` : " (no change)"}`);
