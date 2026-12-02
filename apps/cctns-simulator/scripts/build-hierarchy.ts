/**
 * LLD FR-002 §4.2: data/ap-districts.json -> data/ap-hierarchy.json (fixed internal seed 20261202).
 *   npm --workspace apps/cctns-simulator run build-hierarchy            # (re)write the committed file
 *   npm --workspace apps/cctns-simulator run build-hierarchy -- --check # exit 1 if the committed file differs
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { buildHierarchy, serialiseHierarchy, DATA_DIR } from "../src/generator/masters";

const file = path.join(DATA_DIR, "ap-hierarchy.json");
const h = buildHierarchy();
const text = serialiseHierarchy(h);
const st = h.nodes.filter((n) => n.level === "POLICE_STATION");
const summary = `districts=${h.nodes.filter((n) => n.level === "DISTRICT").length} stations=${st.length} coords_withheld=${st.filter((n) => n.coords_withheld).length}`;
if (process.argv.includes("--check")) {
  const committed = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (committed !== text) {
    console.error(`[HIERARCHY] ${file} differs from the regenerated hierarchy (${summary}); run build-hierarchy and commit`);
    process.exit(1);
  }
  console.log(`[HIERARCHY] ok: committed file equals regenerated (${summary})`);
} else {
  writeFileSync(file, text);
  console.log(`[HIERARCHY] wrote ${file} (${summary})`);
}
