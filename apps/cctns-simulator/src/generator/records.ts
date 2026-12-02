/**
 * Records (IIF-1 … IIF-7, persons, masters, truth) — LLD FR-002 §5.3 steps 1 and 8, §5.4–5.8, §5.11.
 * Every FIR is processed in chronological order of fir_reg_dt (ties: planting step, then draw order); ids are
 * assigned sequentially from the profile's id base (D-5). All random draws come from stream `records`.
 * Output: one Table per database table, rows already in primary-key order, every value as its COPY-text string.
 */
import { createHash } from "node:crypto";
import { Alias } from "./alias";
import { DAY, dayOf, fmtDate, fmtTs, yearOf } from "./calendar";
import { AccusedPlan, Ctx, FirPlan, STEP, stationInDist } from "./careers";
import { TOP_HEADS, courtsOf, kmToLat, kmToLong } from "./masters";
import type { AnomalyPlan, HotspotPlan } from "./planting";
import { Rng, stream } from "./prng";
import { verhoeffCheckDigit } from "./verhoeff";

export type Cell = string | null;
export interface Table {
  schema: string;
  name: string;
  columns: string[];
  types: string[]; // PostgreSQL types used for the unnest casts in load.ts
  rows: Cell[][];
}

export const BNS_FROM = dayOf("2024-07-01") * DAY;
export const ID_BASE = { train: 1, holdout: 50000001 } as const;
const WEAPONS = ["knife", "stick", "iron rod", "country-made pistol", "stone"];
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** UUID from sha256(text): first 16 bytes, version nibble 5, RFC 4122 variant (LLD §5.2). */
export function uuidFromSha256(text: string): string {
  const b = createHash("sha256").update(text, "utf8").digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function runIdOf(seed: number, profile: string): string {
  return uuidFromSha256(`cctns-gen|${seed}|${profile}`);
}

export interface RecordStats {
  firCount: number;
  persons: number;
  leafCounts: Record<string, number>; // all generated FIRs (incl. prior FIRs before the period)
  monthCounts: number[]; // FIRs registered inside the profile period, per calendar month (0..11)
  periodFirs: number;
  repeatOffenders: number;
  firIdByOrder: Map<number, number>;
  minNonPriorTs: number;
  maxNonPriorTs: number;
  rowCounts: Record<string, number>;
}

export interface RecordsOutput {
  tables: Table[];
  stats: RecordStats;
}

function tbl(schema: string, name: string, spec: [string, string][]): Table {
  return { schema, name, columns: spec.map((s) => s[0]), types: spec.map((s) => s[1]), rows: [] };
}

export function masterTables(ctx: Ctx): Table[] {
  const m = ctx.m;
  const state = tbl("cctns", "m_state", [["state_cd", "varchar"], ["state_name", "text"]]);
  state.rows.push(["28", "Andhra Pradesh"]);
  const dist = tbl("cctns", "m_district", [["dist_cd", "varchar"], ["state_cd", "varchar"], ["dist_name_en", "text"], ["dist_name_te", "text"]]);
  for (const d of [...m.districts].sort((a, b) => cmp(a.dist_cd, b.dist_cd))) dist.rows.push([d.dist_cd, "28", d.name_en, d.name_te]);
  const ps = tbl("cctns", "m_police_station", [["ps_cd", "varchar"], ["dist_cd", "varchar"], ["ps_name_en", "text"], ["ps_name_te", "text"], ["ps_lat", "numeric"], ["ps_long", "numeric"], ["active_flag", "char"]]);
  for (const s of [...m.stations].sort((a, b) => cmp(a.ps_cd, b.ps_cd)))
    ps.rows.push([s.ps_cd, s.dist_cd, s.name_en, s.name_te, s.lat === null ? null : s.lat.toFixed(6), s.long === null ? null : s.long.toFixed(6), "Y"]);
  const act = tbl("cctns", "m_act", [["act_cd", "varchar"], ["act_name", "text"], ["act_short", "varchar"]]);
  for (const a of [...m.acts].sort((x, y) => cmp(x.act_cd, y.act_cd))) act.rows.push([a.act_cd, a.act_name, a.act_short]);
  const sec = tbl("cctns", "m_section", [["act_cd", "varchar"], ["section_cd", "varchar"], ["section_desc", "text"]]);
  for (const s of [...m.sections].sort((x, y) => cmp(x.act_cd, y.act_cd) || cmp(x.section_cd, y.section_cd))) sec.rows.push([s.act_cd, s.section_cd, s.section_desc]);
  const head = tbl("cctns", "m_crime_head", [["crime_head_cd", "varchar"], ["crime_head_en", "text"], ["crime_head_te", "text"], ["parent_cd", "varchar"]]);
  const heads: Cell[][] = [...m.tops.map((t) => [t.crime_head_cd, t.crime_head_en, t.crime_head_te, null]), ...m.leaves.map((l) => [l.crime_head_cd, l.crime_head_en, l.crime_head_te, l.parent_cd])];
  head.rows = heads.sort((a, b) => cmp(a[0] as string, b[0] as string));
  const court = tbl("cctns", "m_court", [["court_cd", "varchar"], ["dist_cd", "varchar"], ["court_name", "text"]]);
  court.rows = m.districts.flatMap((d) => courtsOf(d).map((c) => [c.court_cd, c.dist_cd, c.court_name] as Cell[])).sort((a, b) => cmp(a[0] as string, b[0] as string));
  return [state, dist, ps, act, sec, head, court];
}

/** cctns_scope.station_scope rows (ps_cd, node_path) from the hierarchy file (D-2). Not part of the canonical dump. */
export function stationScopeRows(ctx: Ctx): [string, string][] {
  return ctx.m.stations.map((s) => [s.ps_cd, s.path] as [string, string]).sort((a, b) => cmp(a[0], b[0]));
}

export function buildRecords(
  ctx: Ctx,
  runId: string,
  hotspots: HotspotPlan[],
  anomalies: AnomalyPlan[],
  runRow: { params: string; card: string } | null,
): RecordsOutput {
  const rng: Rng = stream(ctx.seed, ctx.profile, "records");
  const m = ctx.m;
  const tops = TOP_HEADS as readonly string[];
  const base = ID_BASE[ctx.profile];
  const { start, end } = ctx.period;
  const firs = [...ctx.firs].sort((a, b) => a.ts - b.ts || STEP[a.kind] - STEP[b.kind] || a.order - b.order);

  const T = {
    person: tbl("cctns", "t_person", [["person_id", "bigint"], ["name_en", "text"], ["name_te", "text"], ["gender_cd", "char"], ["age_yrs", "smallint"], ["relative_name", "text"], ["address_text", "text"], ["dist_cd", "varchar"], ["mobile_no", "varchar"], ["uid_no", "varchar"]]),
    fir: tbl("cctns", "t_fir_registration", [["fir_id", "bigint"], ["fir_reg_num", "varchar"], ["ps_cd", "varchar"], ["fir_reg_dt", "timestamp"], ["info_receipt_dt", "timestamp"], ["occ_from_dt", "timestamp"], ["occ_to_dt", "timestamp"], ["occ_place_text", "text"], ["occ_lat", "numeric"], ["occ_long", "numeric"], ["occ_geo_prec_cd", "char"], ["complainant_id", "bigint"], ["brief_facts", "text"], ["fir_status_cd", "varchar"], ["record_version", "integer"], ["updated_dt", "timestamp"]]),
    sec: tbl("cctns", "t_fir_act_section", [["fir_id", "bigint"], ["act_cd", "varchar"], ["section_cd", "varchar"]]),
    crime: tbl("cctns", "t_crime_details", [["fir_id", "bigint"], ["crime_head_cd", "varchar"], ["modus_operandi", "text"], ["property_value", "numeric"], ["weapon_used", "text"]]),
    fp: tbl("cctns", "t_fir_person", [["fir_id", "bigint"], ["person_id", "bigint"], ["role_cd", "varchar"]]),
    arrest: tbl("cctns", "t_arrest", [["arrest_id", "bigint"], ["fir_id", "bigint"], ["person_id", "bigint"], ["arrest_type_cd", "varchar"], ["arrest_dt", "timestamp"], ["ps_cd", "varchar"]]),
    seizure: tbl("cctns", "t_property_seizure", [["seizure_id", "bigint"], ["fir_id", "bigint"], ["property_type_cd", "varchar"], ["description", "text"], ["quantity", "numeric"], ["unit_cd", "varchar"], ["value_inr", "numeric"], ["seizure_dt", "timestamp"]]),
    report: tbl("cctns", "t_final_report", [["final_report_id", "bigint"], ["fir_id", "bigint"], ["report_type_cd", "varchar"], ["report_dt", "timestamp"], ["court_cd", "varchar"], ["accused_count", "smallint"]]),
    disposal: tbl("cctns", "t_court_disposal", [["disposal_id", "bigint"], ["fir_id", "bigint"], ["court_cd", "varchar"], ["disposal_dt", "timestamp"], ["result_cd", "varchar"]]),
    appeal: tbl("cctns", "t_appeal", [["appeal_id", "bigint"], ["disposal_id", "bigint"], ["appeal_dt", "timestamp"], ["appellate_court", "varchar"], ["result_cd", "varchar"]]),
  };
  const ids = { person: base, fir: base, arrest: base, seizure: base, report: base, disposal: base, appeal: base };
  const serial = new Map<string, number>();
  const accusedId = new Map<number, number>(); // accused-plan index -> person_id
  const distAlias = ctx.distAlias;
  const resultAlias = new Alias([0.3, 0.45, 0.05, 0.1, 0.1]);
  const RESULTS = ["CONV", "ACQ", "DISC", "COMP", "PEND"];
  const leafCounts: Record<string, number> = Object.fromEntries(m.leaves.map((l) => [l.crime_head_cd, 0]));
  const monthCounts = new Array(12).fill(0);
  let periodFirs = 0;
  let minNP = Infinity;
  let maxNP = -Infinity;
  const firIdByOrder = new Map<number, number>();

  const newPerson = (gender: "M" | "F" | "T", age: number, firDist: number, firSt: number): number => {
    const given = gender === "M" ? rng.pick(m.names.male) : rng.pick(m.names.female);
    const house = rng.pick(m.names.house);
    const rel = rng.pick(m.names.male);
    let di = firDist;
    let st = firSt;
    if (!rng.bern(0.9)) {
      for (let k = 0; k < 100 && di === firDist; k++) di = distAlias.draw(rng);
      st = di === firDist ? firSt : stationInDist(ctx, rng, di);
    }
    const addr = `H.No ${rng.int(1, 999)}-${rng.int(1, 99)}, ${m.stations[st].name_en} area, ${m.districts[di].name_en}`;
    let uid: string | null = null;
    if (rng.bern(0.7)) {
      let payload = String(rng.int(2, 9));
      for (let k = 0; k < 10; k++) payload += String(rng.int(0, 9));
      const valid = verhoeffCheckDigit(payload);
      uid = payload + String((valid + 1 + Math.floor(rng.uniform() * 9)) % 10);
    }
    let mobile: string | null = null;
    if (rng.bern(0.8)) {
      mobile = "5";
      for (let k = 0; k < 9; k++) mobile += String(rng.int(0, 9));
    }
    const id = ids.person++;
    T.person.rows.push([String(id), `${house[0]} ${given[0]}`, `${house[1]} ${given[1]}`, gender, String(age), `${house[0]} ${rel[0]}`, addr, m.districts[di].dist_cd, mobile, uid]);
    return id;
  };
  const otherGender = (): "M" | "F" => (rng.bern(0.6) ? "M" : "F");

  for (const f of firs) {
    const s = m.stations[f.st];
    const d = m.districts[s.distIdx];
    const leaf = m.leaves[f.leaf];
    const top = tops[ctx.leafTop[f.leaf]];
    const firId = ids.fir++;
    firIdByOrder.set(f.order, firId);
    leafCounts[leaf.crime_head_cd]++;
    if (f.ts >= start && f.ts <= end) {
      periodFirs++;
      monthCounts[new Date(f.ts * 1000).getUTCMonth()]++;
    }
    if (f.kind !== "prior") {
      minNP = Math.min(minNP, f.ts);
      maxNP = Math.max(maxNP, f.ts);
    }
    const year = yearOf(f.ts);
    const key = `${s.ps_cd}|${year}`;
    // holdout prior FIRs dated inside the train period take serials from 90001 so their numbers never collide
    const off = ctx.profile === "holdout" && f.ts < start ? 90000 : 0;
    const n = (serial.get(key) ?? 0) + 1;
    serial.set(key, n);
    const regNum = `${s.ps_cd}/${year}/${String(n + off).padStart(5, "0")}`;
    const info = f.ts - Math.floor(rng.uniform() * 7200);
    const occFrom = info - Math.floor(Math.min(rng.exponential(18 * 3600), 30 * DAY));
    const occTo = occFrom + Math.floor(rng.uniform() * 10800);
    let prec: "O" | "S" | "N";
    let lat: string | null = null;
    let long: string | null = null;
    if (f.occ) {
      prec = "O";
      lat = f.occ.lat.toFixed(6);
      long = f.occ.long.toFixed(6);
    } else {
      const u = rng.uniform();
      prec = u < 0.85 ? "O" : u < 0.97 ? "S" : "N";
      const dy = rng.normal(0, s.radius_km / 2);
      const dx = rng.normal(0, s.radius_km / 2);
      if (prec === "O" && s.lat === null) prec = "S"; // withheld-coordinate station: no point can be given
      if (prec === "O") {
        lat = ((s.lat as number) + kmToLat(dy)).toFixed(6);
        long = ((s.long as number) + kmToLong(dx, s.lat as number)).toFixed(6);
      }
    }
    const mo = rng.pick(m.mo[leaf.crime_head_cd]);
    let propertyValue: string | null = null;
    const pv = Math.round(Math.exp(rng.normal(Math.log(25000), 1.0)) / 100) * 100;
    if (top === "PRP" || top === "ECO") propertyValue = pv.toFixed(2);
    let weapon: string | null;
    const wu = rng.uniform();
    const wv = rng.pick(WEAPONS);
    if (f.kind === "index") weapon = f.weapon ?? null;
    else {
      const pw = top === "BOD" ? 0.4 : leaf.crime_head_cd === "PRP_ROB" || leaf.crime_head_cd === "PRP_DAC" ? 0.5 : 0.05;
      weapon = wu < pw ? wv : null;
    }

    // persons: victims, complainant, accused, witnesses
    const roles: [number, string][] = [];
    const victims: number[] = [];
    const nVict = top === "BOD" || top === "CAW" ? 1 : top === "PRP" ? (rng.bern(0.3) ? 1 : 0) : 0;
    for (let k = 0; k < nVict; k++) {
      const g = top === "CAW" ? "F" : otherGender();
      const age = leaf.crime_head_cd === "CAW_POC" ? rng.int(6, 17) : rng.int(18, 75);
      victims.push(newPerson(g, age, s.distIdx, f.st));
    }
    const cu = rng.uniform();
    let complainant: number;
    if ((top === "BOD" || top === "CAW") && victims.length > 0 && cu >= 0.9) complainant = victims[0];
    else complainant = newPerson(otherGender(), rng.int(18, 75), s.distIdx, f.st);
    const accused: number[] = [];
    for (const a of f.accused) {
      let pid = accusedId.get(a);
      if (pid === undefined) {
        const ap: AccusedPlan = ctx.accused[a];
        pid = newPerson(ap.gender, ap.age, s.distIdx, f.st);
        accusedId.set(a, pid);
      }
      accused.push(pid);
    }
    const nWit = Math.min(3, rng.poisson(0.8));
    const witnesses: number[] = [];
    for (let k = 0; k < nWit; k++) witnesses.push(newPerson(otherGender(), rng.int(18, 75), s.distIdx, f.st));
    roles.push([complainant, "COMP"]);
    for (const v of victims) roles.push([v, "VIC"]);
    for (const a of accused) roles.push([a, "ACC"]);
    for (const w of witnesses) roles.push([w, "WIT"]);
    const seen = new Set<string>();
    for (const [pid, role] of roles.sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]))) {
      const k = `${pid}|${role}`;
      if (seen.has(k)) continue;
      seen.add(k);
      T.fp.rows.push([String(firId), String(pid), role]);
    }

    // sections (BNS from 2024-07-01, IPC before; p 0.25 one extra section of the same act within the same head)
    const regime = f.ts >= BNS_FROM ? "section_from_2024_07_01" : "section_before_2024_07_01";
    const main = leaf[regime];
    const secs = new Map<string, [string, string]>([[`${main.act_cd}|${main.section_cd}`, [main.act_cd, main.section_cd]]]);
    const extra = rng.bern(0.25);
    const eu = rng.uniform();
    if (extra) {
      const cands = [...new Set(ctx.leafIdxByTop[ctx.leafTop[f.leaf]].map((i) => m.leaves[i][regime]).filter((x) => x.act_cd === main.act_cd && x.section_cd !== main.section_cd).map((x) => x.section_cd))].sort(cmp);
      if (cands.length) {
        const sc = cands[Math.floor(eu * cands.length)];
        secs.set(`${main.act_cd}|${sc}`, [main.act_cd, sc]);
      }
    }
    for (const [a, sc] of [...secs.values()].sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]))) T.sec.rows.push([String(firId), a, sc]);
    T.crime.rows.push([String(firId), leaf.crime_head_cd, mo, propertyValue, weapon]);

    // arrests
    for (const pid of accused) {
      const u = rng.uniform();
      const u2 = rng.uniform();
      const off30 = Math.floor(rng.uniform() * 30 * DAY);
      const off60 = Math.floor(rng.uniform() * 60 * DAY);
      let type: string | null = null;
      let at = 0;
      if (u < 0.6) {
        type = "ARR";
        at = f.ts + off30;
      } else if (u2 < 0.05) {
        type = "SUR";
        at = f.ts + off60;
      }
      if (type && at <= end) T.arrest.rows.push([String(ids.arrest++), String(firId), String(pid), type, fmtTs(at), s.ps_cd]);
    }
    // seizures
    const su = rng.uniform();
    const sType = rng.pick(["GOLD", "CASH", "VEH", "MOB"]);
    const sq = rng.uniform();
    const sAt = f.ts + Math.floor(rng.uniform() * 10 * DAY);
    let seizure: Cell[] | null = null;
    if (top === "PRP" && su < 0.3) {
      if (sType === "GOLD") seizure = [sType, "Gold ornaments", (5 + Math.floor(sq * 96)).toFixed(3), "G", propertyValue];
      else if (sType === "CASH") seizure = [sType, "Cash", null, null, propertyValue];
      else if (sType === "VEH") seizure = [sType, "Vehicle", "1.000", "NOS", propertyValue];
      else seizure = [sType, "Mobile phone", "1.000", "NOS", propertyValue];
    } else if (leaf.crime_head_cd === "OTH_NDP" && su < 0.9) seizure = ["DRUG", "Ganja", (0.1 + sq * 49.9).toFixed(3), "KG", null];
    else if (leaf.crime_head_cd === "OTH_EXC" && su < 0.9) seizure = ["LIQ", "Illicit liquor", (5 + sq * 195).toFixed(3), "L", null];
    else if (leaf.crime_head_cd === "OTH_ARM" && su < 0.95) seizure = ["ARMS", "Unlicensed weapon", (1 + Math.floor(sq * 2)).toFixed(3), "NOS", null];
    if (seizure && sAt <= end) T.seizure.rows.push([String(ids.seizure++), String(firId), seizure[0], seizure[1], seizure[2], seizure[3], seizure[4], fmtTs(sAt)]);

    // final report, disposal, appeal, status
    const ru = rng.uniform();
    const ru2 = rng.uniform();
    const csAt = f.ts + Math.floor((60 + rng.uniform() * 120) * DAY);
    const frAt = f.ts + Math.floor((90 + rng.uniform() * 275) * DAY);
    let report: [string, number] | null = null;
    if (accused.length > 0) {
      if (ru < 0.65) report = ["CS", csAt];
      else if (ru2 < 0.1) report = ["FR", frAt];
    } else if (ru < 0.35) report = ["FR", frAt];
    const jmfc = `${d.dist_cd}C02`;
    let status = "UI";
    const du = rng.uniform();
    const dAtOff = Math.floor((1 + rng.uniform() * 2) * 365 * DAY);
    const result = RESULTS[resultAlias.draw(rng)];
    const au = rng.uniform();
    const aOff = Math.floor((30 + rng.uniform() * 60) * DAY);
    if (report && report[1] <= end) {
      T.report.rows.push([String(ids.report++), String(firId), report[0], fmtTs(report[1]), jmfc, String(accused.length)]);
      status = report[0];
      if (report[0] === "CS" && du < 0.3 && report[1] + dAtOff <= end) {
        const dispAt = report[1] + dAtOff;
        const dispId = ids.disposal++;
        T.disposal.rows.push([String(dispId), String(firId), jmfc, fmtTs(dispAt), result]);
        if (result !== "PEND") status = "CL";
        if (result === "CONV" && au < 0.15 && dispAt + aOff <= end)
          T.appeal.rows.push([String(ids.appeal++), String(dispId), fmtTs(dispAt + aOff), `${d.dist_cd}C01`, "PEND"]);
      }
    }
    T.fir.rows.push([String(firId), regNum, s.ps_cd, fmtTs(f.ts), fmtTs(info), fmtTs(occFrom), fmtTs(occTo), `Near ${s.name_en}, ${d.name_en}`, lat, long, prec, String(complainant), `${mo}. Reported by complainant at ${s.name_en}.`, status, "1", fmtTs(f.ts)]);
  }

  // truth
  const run = tbl("cctns_truth", "generator_run", [["run_id", "uuid"], ["seed", "bigint"], ["profile", "varchar"], ["params", "jsonb"], ["generator_card", "text"]]);
  if (runRow) run.rows.push([runId, String(ctx.seed), ctx.profile, runRow.params, runRow.card]);
  const hot = tbl("cctns_truth", "hotspot", [["hotspot_id", "uuid"], ["run_id", "uuid"], ["crime_head_cd", "varchar"], ["centre_lat", "numeric"], ["centre_long", "numeric"], ["radius_m", "integer"], ["active_from", "date"], ["active_to", "date"]]);
  hot.rows = hotspots
    .map((h) => [uuidFromSha256(`${runId}|hotspot|${h.n}`), runId, h.top, h.centreLat.toFixed(6), h.centreLong.toFixed(6), String(h.radiusM), fmtDate(h.activeFromDay), fmtDate(h.activeToDay)] as Cell[])
    .sort((a, b) => cmp(a[0] as string, b[0] as string));
  const anom = tbl("cctns_truth", "anomaly_station_week", [["run_id", "uuid"], ["ps_cd", "varchar"], ["crime_head_cd", "varchar"], ["week_start", "date"]]);
  anom.rows = anomalies
    .map((a) => [runId, m.stations[a.st].ps_cd, a.top, fmtDate(a.weekStartDay)] as Cell[])
    .sort((a, b) => cmp(a[1] as string, b[1] as string) || cmp(a[2] as string, b[2] as string) || cmp(a[3] as string, b[3] as string));
  const rep = tbl("cctns_truth", "repeat_offender", [["run_id", "uuid"], ["person_id", "bigint"]]);
  const rIds: number[] = [];
  ctx.accused.forEach((a, i) => {
    if (a.cls === "R" && accusedId.has(i)) rIds.push(accusedId.get(i) as number);
  });
  rep.rows = rIds.sort((a, b) => a - b).map((id) => [runId, String(id)]);

  const tables = [...masterTables(ctx), T.person, T.fir, T.sec, T.crime, T.fp, T.arrest, T.seizure, T.report, T.disposal, T.appeal, run, hot, anom, rep];
  const rowCounts = Object.fromEntries(tables.map((t) => [`${t.schema}.${t.name}`, t.rows.length]));
  return {
    tables,
    stats: {
      firCount: firs.length,
      persons: T.person.rows.length,
      leafCounts,
      monthCounts,
      periodFirs,
      repeatOffenders: rIds.length,
      firIdByOrder,
      minNonPriorTs: minNP,
      maxNonPriorTs: maxNP,
      rowCounts,
    },
  };
}

/** Helper for FirPlan consumers outside this module. */
export type { FirPlan };
