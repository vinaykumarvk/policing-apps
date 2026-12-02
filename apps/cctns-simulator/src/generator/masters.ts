/**
 * Committed data files and masters (LLD FR-002 §4, §5.3 step 1).
 * - buildHierarchy(): §4.2 algorithm (stream `hierarchy`, seed 20261202, profile `masters`) -> data/ap-hierarchy.json
 * - loadMasters(): reads the committed files and derives the station sampling weights p(s) (§5.3 step 3).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { stream } from "./prng";

export const DATA_DIR = path.resolve(__dirname, "../../data");
const readJson = <T>(name: string): T => JSON.parse(readFileSync(path.join(DATA_DIR, name), "utf8")) as T;

export interface DistrictRow {
  idx: number;
  dist_cd: string;
  name_en: string;
  name_te: string;
  hq_lat: number;
  hq_long: number;
  pop_lakh: number;
  range: string;
  coastal: boolean;
}
export interface RangeRow {
  code: string;
  level: "RANGE" | "COMMISSIONERATE";
  name_en: string;
  name_te: string;
}
export interface HierarchyNode {
  node_id: string;
  code: string;
  level: string;
  name_en: string;
  name_te: string;
  parent_code: string | null;
  path: string;
  cctns_ps_cd: string | null;
  latitude: number | null;
  longitude: number | null;
  radius_km: number | null;
  weight: number | null;
  coords_withheld: boolean;
}
export interface HierarchyFile {
  version: 1;
  generated_by: "build-hierarchy.ts";
  nodes: HierarchyNode[];
}

export const HIERARCHY_SEED = 20261202;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const r3 = (x: number) => Math.round(x * 1e3) / 1e3;
const p2 = (n: number) => String(n).padStart(2, "0");

/** km offsets -> degrees (§4.2 step 3). */
export function kmToLat(km: number): number {
  return km / 110.574;
}
export function kmToLong(km: number, atLat: number): number {
  return km / (111.32 * Math.cos((atLat * Math.PI) / 180));
}

/** §4.2 — deterministic hierarchy (26 districts, ~900 stations). */
export function buildHierarchy(): HierarchyFile {
  const { districts, ranges } = readJson<{ districts: DistrictRow[]; ranges: RangeRow[] }>("ap-districts.json");
  const rng = stream(HIERARCHY_SEED, "masters", "hierarchy");
  const sumPop = districts.reduce((a, d) => a + d.pop_lakh, 0);
  const nodes: HierarchyNode[] = [];
  const base = { cctns_ps_cd: null, latitude: null, longitude: null, radius_km: null, weight: null, coords_withheld: false };
  nodes.push({ ...base, node_id: "AP", code: "AP", level: "STATE", name_en: "Andhra Pradesh", name_te: "ఆంధ్రప్రదేశ్", parent_code: null, path: "ap" });
  for (const r of ranges) {
    const code = r.code.toUpperCase();
    nodes.push({ ...base, node_id: code, code, level: r.level, name_en: r.name_en, name_te: r.name_te, parent_code: "AP", path: `ap.${r.code}` });
  }
  for (const d of districts) {
    const rangeCode = d.range.toUpperCase();
    const dPath = `ap.${d.range}.dst_${d.dist_cd}`;
    nodes.push({ ...base, node_id: d.dist_cd, code: d.dist_cd, level: "DISTRICT", name_en: d.name_en, name_te: d.name_te, parent_code: rangeCode, path: dPath, latitude: d.hq_lat, longitude: d.hq_long });
    const nSt = Math.max(12, Math.round((900 * d.pop_lakh) / sumPop));
    const nSdv = Math.ceil(nSt / 10);
    let circleCounter = 0;
    const sdvStations: number[][] = Array.from({ length: nSdv }, () => []);
    for (let k = 0; k < nSt; k++) sdvStations[k % nSdv].push(k);
    for (let s = 0; s < nSdv; s++) {
      const sdvCode = `${d.dist_cd}${p2(s + 1)}`;
      const sdvPath = `${dPath}.sdv_${sdvCode}`;
      nodes.push({ ...base, node_id: sdvCode, code: sdvCode, level: "SUB_DIVISION", name_en: `${d.name_en} Sub-Division ${s + 1}`, name_te: `${d.name_te} సబ్-డివిజన్ ${s + 1}`, parent_code: d.dist_cd, path: sdvPath });
      const members = sdvStations[s];
      const nCir = Math.ceil(members.length / 3);
      const cirStations: number[][] = Array.from({ length: nCir }, () => []);
      members.forEach((k, j) => cirStations[j % nCir].push(k));
      for (let c = 0; c < nCir; c++) {
        const cirNo = ++circleCounter; // district-wide running number, so circle names are unique in a district
        const cirCode = `${sdvCode}${p2(c + 1)}`;
        const cirPath = `${sdvPath}.cir_${cirCode}`;
        nodes.push({ ...base, node_id: cirCode, code: cirCode, level: "CIRCLE", name_en: `${d.name_en} Circle ${cirNo}`, name_te: `${d.name_te} సర్కిల్ ${cirNo}`, parent_code: sdvCode, path: cirPath });
        for (const k of cirStations[c]) {
          const psCd = `${d.dist_cd}${String(k + 1).padStart(4, "0")}`;
          nodes.push({ ...base, node_id: psCd, code: psCd, level: "POLICE_STATION", name_en: `${d.name_en} PS ${p2(k + 1)}`, name_te: `${d.name_te} పోలీస్ స్టేషన్ ${p2(k + 1)}`, parent_code: cirCode, path: `${cirPath}.ps_${psCd}`, cctns_ps_cd: psCd });
        }
      }
    }
    // Station attributes are drawn in station order k = 0..nSt-1 (independent of the tree layout above).
    const byCode = new Map(nodes.filter((n) => n.level === "POLICE_STATION" && n.code.startsWith(d.dist_cd)).map((n) => [n.code, n]));
    for (let k = 0; k < nSt; k++) {
      const n = byCode.get(`${d.dist_cd}${String(k + 1).padStart(4, "0")}`) as HierarchyNode;
      const u = rng.uniform();
      const u2 = rng.uniform();
      const u3 = rng.uniform();
      const uW = rng.uniform();
      const w = Math.exp(rng.normal(0, 0.5));
      const r = 35 * Math.sqrt(u);
      const thetaDeg = d.coastal ? 315 + (u2 - 0.5) * 180 : 360 * u2;
      const th = (thetaDeg * Math.PI) / 180;
      const lat = d.hq_lat + (r * Math.cos(th)) / 110.574;
      const lon = d.hq_long + (r * Math.sin(th)) / (111.32 * Math.cos((d.hq_lat * Math.PI) / 180));
      n.coords_withheld = uW < 0.01;
      n.latitude = n.coords_withheld ? null : r6(lat);
      n.longitude = n.coords_withheld ? null : r6(lon);
      n.radius_km = r3(2 + 4 * u3);
      n.weight = r6(w);
    }
  }
  nodes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { version: 1, generated_by: "build-hierarchy.ts", nodes };
}

export function serialiseHierarchy(h: HierarchyFile): string {
  return JSON.stringify(h, null, 2) + "\n";
}

// ───────────── loaded masters ─────────────
export interface Station {
  i: number;
  ps_cd: string;
  dist_cd: string;
  distIdx: number;
  name_en: string;
  name_te: string;
  lat: number | null;
  long: number | null;
  radius_km: number;
  weight: number;
  path: string;
  p: number; // p(s) = pop_d/Σpop × weight/Σ_{s∈d} weight
}
export interface Leaf {
  crime_head_cd: string;
  crime_head_en: string;
  crime_head_te: string;
  parent_cd: string;
  section_from_2024_07_01: { act_cd: string; section_cd: string };
  section_before_2024_07_01: { act_cd: string; section_cd: string };
}
export interface Masters {
  districts: DistrictRow[];
  distWeight: number[]; // pop share
  stations: Station[];
  stationsByDist: number[][];
  hierarchy: HierarchyFile;
  tops: { crime_head_cd: string; crime_head_en: string; crime_head_te: string; parent_cd: null }[];
  leaves: Leaf[];
  acts: { act_cd: string; act_name: string; act_short: string }[];
  sections: { act_cd: string; section_cd: string; section_desc: string }[];
  names: { male: [string, string][]; female: [string, string][]; house: [string, string][] };
  calibration: Calibration;
  hourWeights: number[];
  mo: Record<string, string[]>;
}
export interface Calibration {
  crime_head_share: { source: string; year: number; shares: Record<string, number>; tables?: Record<string, string> };
  monthly_index: { source: string; values: number[] };
  district_head_tilt: Record<string, Record<string, number>>;
}

export const TOP_HEADS = ["BOD", "PRP", "CAW", "ECO", "RTA", "OTH"] as const;

let cache: Masters | null = null;
export function loadMasters(): Masters {
  if (cache) return cache;
  const { districts } = readJson<{ districts: DistrictRow[] }>("ap-districts.json");
  const hierarchy = readJson<HierarchyFile>("ap-hierarchy.json");
  const sumPop = districts.reduce((a, d) => a + d.pop_lakh, 0);
  const distWeight = districts.map((d) => d.pop_lakh / sumPop);
  const distIdx = new Map(districts.map((d, i) => [d.dist_cd, i]));
  const stNodes = hierarchy.nodes.filter((n) => n.level === "POLICE_STATION").sort((a, b) => ((a.cctns_ps_cd as string) < (b.cctns_ps_cd as string) ? -1 : 1));
  const stationsByDist: number[][] = districts.map(() => []);
  const stations: Station[] = stNodes.map((n, i) => {
    const ps = n.cctns_ps_cd as string;
    const dc = ps.slice(0, 4);
    const di = distIdx.get(dc) as number;
    stationsByDist[di].push(i);
    return { i, ps_cd: ps, dist_cd: dc, distIdx: di, name_en: n.name_en, name_te: n.name_te, lat: n.latitude, long: n.longitude, radius_km: n.radius_km as number, weight: n.weight as number, path: n.path, p: 0 };
  });
  stationsByDist.forEach((idxs, di) => {
    const sw = idxs.reduce((a, i) => a + stations[i].weight, 0);
    for (const i of idxs) stations[i].p = (distWeight[di] * stations[i].weight) / sw;
  });
  const heads = readJson<{ top: Masters["tops"]; leaves: Leaf[] }>("crime-heads.json");
  const acts = readJson<{ acts: Masters["acts"]; sections: Masters["sections"] }>("acts-sections.json");
  const names = readJson<Masters["names"]>("names.json");
  const calibration = readJson<Calibration>("calibration.json");
  const hourWeights = readJson<{ weights: number[] }>("hour-profile.json").weights;
  const mo = readJson<{ phrases: Record<string, string[]> }>("modus-operandi.json").phrases;
  cache = { districts, distWeight, stations, stationsByDist, hierarchy, tops: heads.top, leaves: heads.leaves, acts: acts.acts, sections: acts.sections, names, calibration, hourWeights, mo };
  return cache;
}

/** Courts per district (§5.3 step 1): C01 sessions, C02/C03 JMFC I/II. */
export function courtsOf(d: DistrictRow): { court_cd: string; dist_cd: string; court_name: string }[] {
  return [
    { court_cd: `${d.dist_cd}C01`, dist_cd: d.dist_cd, court_name: `Principal District & Sessions Court, ${d.name_en}` },
    { court_cd: `${d.dist_cd}C02`, dist_cd: d.dist_cd, court_name: `Judicial Magistrate of First Class, ${d.name_en} I` },
    { court_cd: `${d.dist_cd}C03`, dist_cd: d.dist_cd, court_name: `Judicial Magistrate of First Class, ${d.name_en} II` },
  ];
}
