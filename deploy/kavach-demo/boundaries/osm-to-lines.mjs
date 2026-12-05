#!/usr/bin/env node
// AM-P16-BOUNDARY step 2a: Overpass `out meta geom` JSON -> tab-separated files for PostGIS COPY.
//   node osm-to-lines.mjs <raw.json> <out-dir>
// lines.tsv: rel_id, role, WKT LINESTRING (EPSG:4326) of every outer/inner way member
// rels.tsv : rel_id, admin_level, name, name_en, name_te, version, timestamp
// Polygon assembly (ring building, holes, validity) is left to PostGIS ST_BuildArea in transform.sh.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [raw, outDir] = process.argv.slice(2);
if (!raw || !outDir) {
  console.error("usage: osm-to-lines.mjs <raw.json> <out-dir>");
  process.exit(2);
}
const clean = (s) => String(s ?? "").replace(/[\t\r\n\\]/g, " ");
const d = JSON.parse(readFileSync(raw, "utf8"));
const lines = [];
const rels = [];
for (const e of d.elements ?? []) {
  if (e.type !== "relation") continue;
  const t = e.tags ?? {};
  rels.push([e.id, t.admin_level, t.name, t["name:en"], t["name:te"], e.version, e.timestamp].map(clean).join("\t"));
  for (const m of e.members ?? []) {
    if (m.type !== "way" || !["outer", "inner", ""].includes(m.role) || !Array.isArray(m.geometry)) continue;
    const pts = m.geometry.filter((g) => g && Number.isFinite(g.lon) && Number.isFinite(g.lat));
    if (pts.length < 2) {
      console.error(`relation ${e.id}: way ${m.ref} has no usable geometry`);
      process.exit(1);
    }
    lines.push(`${e.id}\t${m.role || "outer"}\tLINESTRING(${pts.map((g) => `${g.lon} ${g.lat}`).join(",")})`);
  }
}
writeFileSync(path.join(outDir, "lines.tsv"), lines.join("\n") + "\n");
writeFileSync(path.join(outDir, "rels.tsv"), rels.join("\n") + "\n");
console.error(`[osm-to-lines] relations=${rels.length} way-members=${lines.length}`);
