// The made-up city. Same seed, same city; ages are relative to now, so the demo never goes stale. Coordinates lie in
// Hyderabad so that real roads can be used later; every name, number and vehicle is invented.
const CENTRE = { latitude: 17.44, longitude: 78.45 };
const DAY = 86_400_000;
const MIN = 60_000;
const CATEGORIES = ["chain_snatching", "robbery", "stalking", "eve_teasing", "suspicious_person", "suspicious_vehicle", "bodily_offence"];
const MOS = ["two on a motorcycle", "asks for directions", "helmet kept on", "follows from a bus stop", "poses as an official"];
const COLOURS = ["black", "red", "white", "blue", "silver"];
const WEAPONS = ["knife", "rod", "stick"];
const OWNERS = ["government", "community", "private"];
const STATIONS = ["zon_1.sdv_11.ps_01", "zon_1.sdv_11.ps_02", "zon_1.sdv_12.ps_03", "zon_1.sdv_12.ps_04", "zon_2.sdv_21.ps_05", "zon_2.sdv_21.ps_06", "zon_2.sdv_22.ps_07", "zon_2.sdv_22.ps_08"];

/** Where calls and FIRs have risen lately, over 3 km from the scene so that it changes nothing there. */
export const RISING = offset(CENTRE, 5500, 300);

/** Where the scripted chain snatching happens. */
export const SCENE = { latitude: 17.4412, longitude: 78.4478 };

export interface Rec {
  id: string;
  ageMs: number;
  confidence: number;
  /** a vehicle read again by a camera, epoch ms */
  seenMs?: number;
  /** an FIR is registered this long after the crime */
  afterMs?: number;
  data: Record<string, unknown> & { latitude?: number; longitude?: number };
}

function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function metresBetween(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** A point `m` metres from `p` in direction `deg` (0 = north). */
export function offset(p: { latitude: number; longitude: number }, m: number, deg: number): { latitude: number; longitude: number } {
  const r = (deg * Math.PI) / 180;
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  return { latitude: round(p.latitude + (m * Math.cos(r)) / 111_195), longitude: round(p.longitude + (m * Math.sin(r)) / (111_195 * Math.cos((p.latitude * Math.PI) / 180))) };
}

// The department's own example: 7 suspicious persons, 3 harassment complaints and 2 chain snatchings in 14 days, after few before.
const rising = (id: string, i: number, days: number, category: string, mo: string, extra: object = {}): Rec => ({ id, ageMs: days * DAY, confidence: 0.9, data: { ...offset(RISING, 40 * (i % 7), i * 97), category, mo: [mo], stationPath: `ts.com_demo.${STATIONS[2]}`, ...extra } });
const RISING_CALLS = [
  ...Array.from({ length: 7 }, (_, i) => rising(`CALL-R${i + 1}`, i, 1 + i * 1.7, "suspicious_person", "follows from a bus stop")),
  ...Array.from({ length: 3 }, (_, i) => rising(`CALL-R${i + 8}`, i + 7, 2 + i * 3, "eve_teasing", "follows from a bus stop")),
  ...Array.from({ length: 6 }, (_, i) => rising(`CALL-R${i + 11}`, i + 10, 20 + i * 13, i % 2 ? "suspicious_person" : "robbery", "asks for directions")),
];
const RISING_FIRS = Array.from({ length: 2 }, (_, i) => rising(`FIR-R${i + 1}`, i, 3 + i * 5, "chain_snatching", "two on a motorcycle", { firNo: `DEMO/R${i + 1}/2026`, precision: "exact" }));

export function buildCity(seed = 112): Record<string, Rec[]> {
  const rnd = mulberry32(seed);
  const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];
  const near = (m: number) => offset(CENTRE, Math.sqrt(rnd()) * m, rnd() * 360);
  const many = (n: number, f: (i: number) => Rec) => Array.from({ length: n }, (_, i) => f(i + 1));
  const no = (i: number) => String(i).padStart(3, "0");
  const conf = () => Math.round((0.6 + rnd() * 0.4) * 100) / 100;
  return {
    calls112: [
      { id: "CALL-S1", ageMs: 40 * MIN, confidence: 0.9, data: { ...offset(SCENE, 700, 60), category: "chain_snatching", mo: ["two on a motorcycle"], stationPath: `ts.com_demo.${STATIONS[0]}` } },
      ...RISING_CALLS,
      ...many(300, (i) => ({ id: `CALL-${no(i)}`, ageMs: rnd() * 365 * DAY, confidence: conf(), data: { ...near(9000), category: pick(CATEGORIES), mo: [pick(MOS)], stationPath: `ts.com_demo.${STATIONS[i % STATIONS.length]}` } })),
    ],
    cctns: [
      ...RISING_FIRS,
      { id: "FIR-S1", ageMs: 12 * DAY, afterMs: 90 * MIN, confidence: 1, data: { ...offset(SCENE, 900, 200), firNo: "DEMO/S1/2026", category: "chain_snatching", precision: "exact", stationPath: `ts.com_demo.${STATIONS[0]}`, mo: ["two on a motorcycle"] } },
      { id: "FIR-S2", ageMs: 33 * DAY, afterMs: 150 * MIN, confidence: 1, data: { ...offset(SCENE, 1600, 320), firNo: "DEMO/S2/2026", category: "chain_snatching", precision: "exact", stationPath: `ts.com_demo.${STATIONS[0]}`, mo: ["two on a motorcycle", "helmet kept on"] } },
      ...many(400, (i) => {
        const exact = rnd() < 0.7;
        // every tenth has no time of the crime
        return { id: `FIR-${no(i)}`, ageMs: rnd() * 365 * DAY, ...(i % 10 ? { afterMs: (30 + (i % 36) * 20) * MIN } : {}), confidence: 1, data: { ...near(9000), firNo: `DEMO/${no(i)}/2026`, category: pick(CATEGORIES), precision: exact ? "exact" : "station", stationPath: `ts.com_demo.${pick(STATIONS)}`, mo: [pick(MOS)] } };
      }),
    ],
    techdatum: many(25, (i) => ({ id: `PAT-${no(i)}`, ageMs: rnd() * 60 * DAY, confidence: conf(), data: { ...near(9000), category: pick(CATEGORIES), mo: [pick(MOS)], cases: 2 + Math.floor(rnd() * 6) } })),
    offenders: [
      { id: "OFF-S1", ageMs: 2 * DAY, confidence: 0.9, data: { ...offset(SCENE, 2100, 140), personRef: "DEMO-P-S1", name: "Demo Person S1", categories: ["chain_snatching"], mo: ["two on a motorcycle"], vehicleTypes: ["motorcycle"], weapons: ["knife"], custody: "free", releasedOn: "@21", warrants: 0, cases: [{ category: "chain_snatching", count: 4 }] } },
      ...many(80, (i) => {
        const [ageMs, confidence, place, category] = [rnd() * 30 * DAY, conf(), near(9000), pick(CATEGORIES)];
        return {
          id: `OFF-${no(i)}`, ageMs, confidence,
          data: { ...place, personRef: `DEMO-P-${no(i)}`, name: `Demo Person ${no(i)}`, categories: [category], mo: [pick(MOS)], vehicleTypes: [pick(["motorcycle", "car"])], ...(i % 3 ? { weapons: [WEAPONS[i % WEAPONS.length]] } : {}), custody: pick(["free", "bail", "custody"]), warrants: rnd() < 0.1 ? 1 : 0, cases: [{ category, count: 1 + (i % 4) }] },
        };
      }),
    ],
    cameras: many(220, (i) => ({ id: `CAM-${no(i)}`, ageMs: rnd() * 10 * MIN, confidence: 1, data: { ...(i <= 12 ? offset(SCENE, 40 * i, i * 77) : near(9000)), name: `Demo camera ${no(i)}`, working: i % 9 !== 0, facingDeg: Math.floor(rnd() * 360), viewM: 40 + Math.floor(rnd() * 80), kind: i % 10 === 0 ? "anpr" : i % 4 === 0 ? "junction" : "ordinary", owner: OWNERS[i % 3] } })),
    vehicles: [
      { id: "VEH-S1", ageMs: 3 * MIN, confidence: 0.92, data: { ...offset(SCENE, 1200, 45), registration: "TS09XX4587", type: "motorcycle", colour: "black", linkedToCrime: true } },
      ...many(150, (i) => ({ id: `VEH-${no(i)}`, ageMs: rnd() * DAY, confidence: conf(), data: { ...near(9000), registration: `TS${String(1 + Math.floor(rnd() * 38)).padStart(2, "0")}XX${String(Math.floor(rnd() * 10000)).padStart(4, "0")}`, type: pick(["motorcycle", "car", "auto"]), colour: pick(COLOURS), linkedToCrime: rnd() < 0.05 } })),
    ],
    // every sixth position is over 5 minutes old, which must not be recommended (AC-PAT-2)
    units: many(24, (i) => ({ id: `UNIT-${no(i)}`, ageMs: i % 6 === 0 ? 8 * MIN : rnd() * MIN, confidence: 1, data: { ...near(6000), callSign: `DEMO ${i}`, type: i % 3 === 0 ? "motorcycle" : "car", status: i % 4 === 0 ? "busy" : "free", capabilities: [...(i % 5 === 0 ? ["women_help"] : []), ...(i % 4 === 1 ? ["armed"] : [])] } })),
  };
}
