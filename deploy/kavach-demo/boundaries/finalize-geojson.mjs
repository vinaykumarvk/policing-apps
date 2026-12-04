#!/usr/bin/env node
// AM-P16-BOUNDARY step 2b: map the PostGIS-built OSM features to the police hierarchy and write the committed GeoJSON.
//   node finalize-geojson.mjs <features.json> <ap-hierarchy.json> <fetch.json> <method> <out.geojson>
// The OSM relation id -> hierarchy code table below is authoritative; the OSM name is cross-checked against the
// hierarchy name (normalised, with an explicit alias table) and ANY mismatch, missing or extra district fails loudly.
import { readFileSync, writeFileSync } from "node:fs";

const [featuresFile, hierFile, fetchFile, method, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: finalize-geojson.mjs <features.json> <ap-hierarchy.json> <fetch.json> <method> <out.geojson>");
  process.exit(2);
}

// OSM relation id -> hierarchy node code (STATE "AP"; DISTRICT = LGD-style code in ap-hierarchy.json)
export const RELATION_TO_CODE = {
  2022095: "AP",
  2022096: "2801", // Srikakulam
  13998425: "2802", // Parvathipuram Manyam
  2022097: "2803", // Vizianagaram
  2022111: "2804", // Visakhapatnam
  13999461: "2805", // Alluri Sitharama Raju
  13999884: "2806", // Anakapalli
  13999862: "2807", // Kakinada
  13999603: "2808", // Dr. B.R. Ambedkar Konaseema
  2022126: "2809", // East Godavari
  2022127: "2810", // West Godavari
  13999189: "2811", // Eluru
  2022135: "2812", // Krishna
  14000341: "2813", // NTR
  2022220: "2814", // Guntur
  14000417: "2815", // Palnadu
  13998258: "2816", // Bapatla
  2022278: "2817", // Prakasam
  2022291: "2818", // Sri Potti Sriramulu Nellore
  2022277: "2819", // Kurnool
  14000280: "2820", // Nandyal
  2022303: "2821", // Anantapuramu
  13997968: "2822", // Sri Sathya Sai
  2022290: "2823", // YSR Kadapa
  13997864: "2824", // Annamayya
  13997802: "2825", // Tirupati
  2022304: "2826", // Chittoor
};
// OSM name (normalised) -> hierarchy name (normalised) where they differ after normalisation
const NAME_ALIASES = { anantapur: "anantapuramu" };
const norm = (s) => String(s ?? "").toLowerCase().replace(/\bdistrict\b/g, "").replace(/[^a-z]/g, "");

const fc = JSON.parse(readFileSync(featuresFile, "utf8"));
const hier = JSON.parse(readFileSync(hierFile, "utf8")).nodes;
const fetchInfo = JSON.parse(readFileSync(fetchFile, "utf8"));
const byCode = new Map(hier.filter((n) => n.level === "STATE" || n.level === "DISTRICT").map((n) => [n.code, n]));
const districts = hier.filter((n) => n.level === "DISTRICT");

const errors = [];
const features = [];
const seen = new Set();
for (const f of fc.features ?? []) {
  const p = f.properties;
  const code = RELATION_TO_CODE[p.osm_relation_id];
  const node = code && byCode.get(code);
  if (!node) { errors.push(`OSM relation ${p.osm_relation_id} (${p.osm_name}) has no hierarchy mapping`); continue; }
  const osmName = norm(p.osm_name_en || p.osm_name);
  const want = norm(node.name_en);
  if ((NAME_ALIASES[osmName] ?? osmName) !== want && norm(p.osm_name) !== want) {
    errors.push(`OSM relation ${p.osm_relation_id} name "${p.osm_name}" does not match hierarchy ${code} "${node.name_en}"`);
  }
  if (p.valid !== true) errors.push(`OSM relation ${p.osm_relation_id} geometry invalid after simplification`);
  if (!f.geometry || f.geometry.type !== "MultiPolygon") errors.push(`OSM relation ${p.osm_relation_id} is not a MultiPolygon`);
  seen.add(code);
  features.push({
    type: "Feature",
    properties: {
      node_path: node.path,
      level: node.level,
      name_en: node.name_en,
      name_te: p.osm_name_te || node.name_te,
      osm_relation_id: p.osm_relation_id,
      osm_name: p.osm_name,
      osm_version: p.osm_version,
      osm_timestamp: p.osm_timestamp,
      area_km2: p.area_km2,
      area_km2_unsimplified: p.area_km2_unsimplified,
    },
    geometry: f.geometry,
  });
}
for (const d of districts) if (!seen.has(d.code)) errors.push(`hierarchy district ${d.code} ${d.name_en} has no OSM boundary`);
if (!seen.has("AP")) errors.push("state boundary (AP) missing");
if (features.length !== districts.length + 1) errors.push(`expected ${districts.length + 1} features, got ${features.length}`);
if (errors.length) {
  for (const e of errors) console.error(`[finalize] ERROR ${e}`);
  process.exit(1);
}
features.sort((a, b) => a.properties.node_path.localeCompare(b.properties.node_path));
const doc = {
  type: "FeatureCollection",
  metadata: {
    title: "Andhra Pradesh state and district boundaries (police hierarchy, 26 districts)",
    source: `OpenStreetMap via Overpass API (${fetchInfo.endpoint}), attic snapshot ${fetchInfo.snapshot}, relations pinned by id`,
    snapshot: fetchInfo.snapshot,
    fetched_at: fetchInfo.fetched_at,
    licence: "ODbL-1.0",
    licence_url: "https://opendatacommons.org/licenses/odbl/1-0/",
    attribution: "© OpenStreetMap contributors",
    derived_data: "Derived Database of OpenStreetMap data: simplified polygons mapped to police hierarchy node paths. Distributed under ODbL-1.0 (share-alike); any public use must keep the attribution and offer this derived file under ODbL.",
    pipeline: "deploy/kavach-demo/boundaries/{fetch-osm-boundaries.sh,transform.sh,osm-to-lines.mjs,finalize-geojson.mjs}",
    simplification: method,
    coordinate_precision: "5 decimal places (~1 m)",
    not_included: "Mandals: the police hierarchy has no mandal level; OSM districts created after the snapshot (Polavaram r20181344, Markapuram r20182419, 2026-02-10) are not in the 26-district police hierarchy.",
    survey_of_india: "Depiction not checked against Survey of India maps (AMB-28, operator step).",
  },
  features,
};
writeFileSync(out, JSON.stringify(doc) + "\n");
console.error(`[finalize] wrote ${out}: ${features.length} features`);
