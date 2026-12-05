#!/usr/bin/env node
/**
 * Generator of docs/tests/fixtures/fixture_cctns_alt.sql — the AC-007-2 alternate-schema fixture (CAV-B06; LLD FR-007 §7).
 * Deterministic (mulberry32, seed 20261204): re-running produces a byte-identical file. SYNTHETIC data only (BR-G1):
 * names are combinations from apps/cctns-simulator/data/names.json (Telugu review pending, operator item O-2), stations
 * and hierarchy paths from apps/cctns-simulator/data/ap-hierarchy.json, offence classes from crime-heads.json.
 *
 *   node deploy/kavach-demo/fixtures/gen-fixture-cctns-alt.mjs [--out docs/tests/fixtures/fixture_cctns_alt.sql]
 *
 * §7 requirements met by the output:
 *   1. schema fixture_cctns_alt with 6 tables whose table AND column names differ from every cctns name (PKs/FKs);
 *   2. COMMENT ON every table and column (meaning + "Codes: …" on coded columns) — the dictionary's only semantics;
 *   3. USAGE/SELECT to kavach_query on the fixture, USAGE on schema cctns revoked (discovery sees only the fixture);
 *   4. RLS: case_register by cctns_scope.in_scope(unit_code); case_party / custody_event via EXISTS on case_register;
 *      party visible when linked to an in-scope case; masters offence_class / unit_master without RLS;
 *   5. cctns_scope.station_scope rows for every unit_code (AP hierarchy paths);
 *   6. >= 500 synthetic cases across >= 3 districts (here: 640 cases, 4 districts, 20 units).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const outArg = process.argv.indexOf("--out");
const OUT = path.resolve(ROOT, outArg >= 0 ? process.argv[outArg + 1] : "docs/tests/fixtures/fixture_cctns_alt.sql");

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261204);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

const hierarchy = JSON.parse(readFileSync(path.join(ROOT, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8")).nodes;
const names = JSON.parse(readFileSync(path.join(ROOT, "apps/cctns-simulator/data/names.json"), "utf8"));
const heads = JSON.parse(readFileSync(path.join(ROOT, "apps/cctns-simulator/data/crime-heads.json"), "utf8")).top;

const DISTRICTS = ["2813", "2804", "2814", "2819"]; // NTR, Visakhapatnam, Guntur, Kurnool
const units = [];
for (const d of DISTRICTS) {
  const dist = hierarchy.find((n) => n.level === "DISTRICT" && n.code === d);
  const stations = hierarchy.filter((n) => n.level === "POLICE_STATION" && n.path.startsWith(`${dist.path}.`)).slice(0, 5);
  for (const s of stations) units.push({ code: s.cctns_ps_cd, label: s.name_en, district: dist.name_en, path: s.path });
}

const STATUS = [["OPN", 0.45], ["CHG", 0.35], ["CLS", 0.2]];
const status = () => { const r = rnd(); let acc = 0; for (const [c, p] of STATUS) { acc += p; if (r < acc) return c; } return "CLS"; };
const day = (start, span) => new Date(Date.UTC(2024, 0, 1) + (start + Math.floor(rnd() * span)) * 86400000);
const iso = (d) => d.toISOString().slice(0, 10);

const N_CASES = 640;
const cases = [];
const parties = [];
const links = [];
const events = [];
let partySeq = 0;
let eventSeq = 0;
const newParty = (gender) => {
  const given = pick(gender === "F" ? names.female : names.male);
  const house = pick(names.house);
  partySeq += 1;
  const ref = `PTY${String(partySeq).padStart(6, "0")}`;
  // English transliteration for ~70% of parties, Telugu script for the rest (AMB-02 mix)
  const fullName = rnd() < 0.7 ? `${house[0]} ${given[0]}` : `${house[1]} ${given[1]}`;
  parties.push({ ref, fullName, gender });
  return ref;
};
for (let i = 1; i <= N_CASES; i++) {
  const u = units[(i * 7 + int(0, units.length - 1)) % units.length];
  const reg = day(0, 730);
  const occ = new Date(reg.getTime() - int(0, 10) * 86400000 - int(0, 23) * 3600000);
  const head = heads[int(0, heads.length - 1)];
  const ref = `CR${u.code}${String(i).padStart(5, "0")}`;
  const st = status();
  cases.push({ ref, unit: u.code, reg: iso(reg), occ: occ.toISOString(), cls: head.crime_head_cd, st });
  links.push({ c: ref, p: newParty(rnd() < 0.4 ? "F" : "M"), role: "C" });
  const nAccused = int(0, 2);
  for (let k = 0; k < nAccused; k++) {
    const gender = rnd() < 0.15 ? "F" : "M";
    const p = newParty(gender);
    links.push({ c: ref, p, role: "A" });
    if (st !== "OPN" || rnd() < 0.3) {
      eventSeq += 1;
      const on = new Date(reg.getTime() + int(0, 30) * 86400000);
      events.push({ ref: `EV${String(eventSeq).padStart(6, "0")}`, c: ref, p, kind: "ARR", on: iso(on) });
      if (rnd() < 0.5) {
        eventSeq += 1;
        events.push({ ref: `EV${String(eventSeq).padStart(6, "0")}`, c: ref, p, kind: rnd() < 0.6 ? "BAIL" : "REM", on: iso(new Date(on.getTime() + int(1, 20) * 86400000)) });
      }
    }
  }
  if (rnd() < 0.3) links.push({ c: ref, p: newParty(rnd() < 0.5 ? "F" : "M"), role: "W" });
}

const chunk = (rows, n = 200) => { const out = []; for (let i = 0; i < rows.length; i += n) out.push(rows.slice(i, i + n)); return out; };
const L = [];
L.push(`-- fixture_cctns_alt — AC-007-2 alternate-schema fixture (CAV-B06; LLD FR-007 §7). GENERATED by
-- deploy/kavach-demo/fixtures/gen-fixture-cctns-alt.mjs (deterministic; do not edit by hand). SYNTHETIC data only (BR-G1).
-- Applied to database cctns_alt AFTER docs/spec/ap-kavach/data-model/schema-cctns-sim.sql, as the simulator migrator
-- (bundle-init --phase alt). ${cases.length} cases, ${parties.length} parties, ${links.length} case-party links, ${events.length} custody events,
-- ${units.length} units in ${DISTRICTS.length} districts. Telugu names: synthetic combinations, native review pending (O-2).
BEGIN;
CREATE SCHEMA IF NOT EXISTS fixture_cctns_alt;
COMMENT ON SCHEMA fixture_cctns_alt IS 'Alternate case-register schema (synthetic) used to prove schema-agnostic question answering';

CREATE TABLE fixture_cctns_alt.unit_master (
  unit_code      varchar(12) PRIMARY KEY,
  unit_label     text        NOT NULL,
  district_label text        NOT NULL
);
CREATE TABLE fixture_cctns_alt.offence_class (
  class_code varchar(8) PRIMARY KEY,
  label_en   text       NOT NULL,
  label_te   text       NOT NULL
);
CREATE TABLE fixture_cctns_alt.case_register (
  case_ref           varchar(20) PRIMARY KEY,
  unit_code          varchar(12) NOT NULL REFERENCES fixture_cctns_alt.unit_master (unit_code),
  registered_on      date        NOT NULL,
  occurred_from      timestamptz NOT NULL,
  offence_class_code varchar(8)  NOT NULL REFERENCES fixture_cctns_alt.offence_class (class_code),
  status_code        varchar(3)  NOT NULL CHECK (status_code IN ('OPN','CHG','CLS'))
);
CREATE TABLE fixture_cctns_alt.party (
  party_ref   varchar(12) PRIMARY KEY,
  full_name   text        NOT NULL,
  gender_code char(1)     NOT NULL CHECK (gender_code IN ('M','F'))
);
CREATE TABLE fixture_cctns_alt.case_party (
  case_ref   varchar(20) NOT NULL REFERENCES fixture_cctns_alt.case_register (case_ref),
  party_ref  varchar(12) NOT NULL REFERENCES fixture_cctns_alt.party (party_ref),
  party_role char(1)     NOT NULL CHECK (party_role IN ('C','A','W')),
  PRIMARY KEY (case_ref, party_ref, party_role)
);
CREATE TABLE fixture_cctns_alt.custody_event (
  event_ref  varchar(12) PRIMARY KEY,
  case_ref   varchar(20) NOT NULL REFERENCES fixture_cctns_alt.case_register (case_ref),
  party_ref  varchar(12) NOT NULL REFERENCES fixture_cctns_alt.party (party_ref),
  event_kind varchar(4)  NOT NULL CHECK (event_kind IN ('ARR','BAIL','REM')),
  event_on   date        NOT NULL
);
CREATE INDEX ix_alt_case_unit ON fixture_cctns_alt.case_register (unit_code);
CREATE INDEX ix_alt_case_party_party ON fixture_cctns_alt.case_party (party_ref);
CREATE INDEX ix_alt_custody_case ON fixture_cctns_alt.custody_event (case_ref);

COMMENT ON TABLE fixture_cctns_alt.unit_master IS 'Police units (police stations) that register cases, with their district';
COMMENT ON COLUMN fixture_cctns_alt.unit_master.unit_code IS 'Police unit (station) code';
COMMENT ON COLUMN fixture_cctns_alt.unit_master.unit_label IS 'Police unit (station) name';
COMMENT ON COLUMN fixture_cctns_alt.unit_master.district_label IS 'District the police unit belongs to';
COMMENT ON TABLE fixture_cctns_alt.offence_class IS 'Offence classes (crime heads) a case is registered under';
COMMENT ON COLUMN fixture_cctns_alt.offence_class.class_code IS 'Offence class code. Codes: ${heads.map((h) => `${h.crime_head_cd}=${h.crime_head_en}`).join("; ").replace(/'/g, "''")}';
COMMENT ON COLUMN fixture_cctns_alt.offence_class.label_en IS 'Offence class name in English';
COMMENT ON COLUMN fixture_cctns_alt.offence_class.label_te IS 'Offence class name in Telugu';
COMMENT ON TABLE fixture_cctns_alt.case_register IS 'Register of criminal cases (one row per registered case / FIR)';
COMMENT ON COLUMN fixture_cctns_alt.case_register.case_ref IS 'Case reference number';
COMMENT ON COLUMN fixture_cctns_alt.case_register.unit_code IS 'Police unit (station) that registered the case';
COMMENT ON COLUMN fixture_cctns_alt.case_register.registered_on IS 'Date the case was registered';
COMMENT ON COLUMN fixture_cctns_alt.case_register.occurred_from IS 'Date and time the offence occurred (start)';
COMMENT ON COLUMN fixture_cctns_alt.case_register.offence_class_code IS 'Offence class of the case (see offence_class)';
COMMENT ON COLUMN fixture_cctns_alt.case_register.status_code IS 'Investigation status. Codes: OPN=open / under investigation; CHG=charge sheet filed; CLS=closed';
COMMENT ON TABLE fixture_cctns_alt.party IS 'Persons involved in cases (complainants, accused, witnesses)';
COMMENT ON COLUMN fixture_cctns_alt.party.party_ref IS 'Person reference';
COMMENT ON COLUMN fixture_cctns_alt.party.full_name IS 'Person full name (synthetic)';
COMMENT ON COLUMN fixture_cctns_alt.party.gender_code IS 'Gender. Codes: M=male; F=female';
COMMENT ON TABLE fixture_cctns_alt.case_party IS 'Link between a case and a person, with the person''s role in that case';
COMMENT ON COLUMN fixture_cctns_alt.case_party.case_ref IS 'Case reference (see case_register)';
COMMENT ON COLUMN fixture_cctns_alt.case_party.party_ref IS 'Person reference (see party)';
COMMENT ON COLUMN fixture_cctns_alt.case_party.party_role IS 'Role of the person in the case. Codes: C=complainant; A=accused; W=witness';
COMMENT ON TABLE fixture_cctns_alt.custody_event IS 'Custody events of accused persons (arrest, bail, remand)';
COMMENT ON COLUMN fixture_cctns_alt.custody_event.event_ref IS 'Custody event reference';
COMMENT ON COLUMN fixture_cctns_alt.custody_event.case_ref IS 'Case reference (see case_register)';
COMMENT ON COLUMN fixture_cctns_alt.custody_event.party_ref IS 'Accused person reference (see party)';
COMMENT ON COLUMN fixture_cctns_alt.custody_event.event_kind IS 'Kind of custody event. Codes: ARR=arrest; BAIL=released on bail; REM=remanded to judicial custody';
COMMENT ON COLUMN fixture_cctns_alt.custody_event.event_on IS 'Date of the custody event';
`);
L.push("INSERT INTO fixture_cctns_alt.unit_master (unit_code, unit_label, district_label) VALUES");
L.push(units.map((u) => `  (${q(u.code)}, ${q(u.label)}, ${q(u.district)})`).join(",\n") + ";");
L.push("INSERT INTO fixture_cctns_alt.offence_class (class_code, label_en, label_te) VALUES");
L.push(heads.map((h) => `  (${q(h.crime_head_cd)}, ${q(h.crime_head_en)}, ${q(h.crime_head_te)})`).join(",\n") + ";");
for (const c of chunk(cases)) {
  L.push("INSERT INTO fixture_cctns_alt.case_register (case_ref, unit_code, registered_on, occurred_from, offence_class_code, status_code) VALUES");
  L.push(c.map((r) => `  (${q(r.ref)}, ${q(r.unit)}, ${q(r.reg)}, ${q(r.occ)}, ${q(r.cls)}, ${q(r.st)})`).join(",\n") + ";");
}
for (const c of chunk(parties)) {
  L.push("INSERT INTO fixture_cctns_alt.party (party_ref, full_name, gender_code) VALUES");
  L.push(c.map((r) => `  (${q(r.ref)}, ${q(r.fullName)}, ${q(r.gender)})`).join(",\n") + ";");
}
for (const c of chunk(links)) {
  L.push("INSERT INTO fixture_cctns_alt.case_party (case_ref, party_ref, party_role) VALUES");
  L.push(c.map((r) => `  (${q(r.c)}, ${q(r.p)}, ${q(r.role)})`).join(",\n") + ";");
}
for (const c of chunk(events)) {
  L.push("INSERT INTO fixture_cctns_alt.custody_event (event_ref, case_ref, party_ref, event_kind, event_on) VALUES");
  L.push(c.map((r) => `  (${q(r.ref)}, ${q(r.c)}, ${q(r.p)}, ${q(r.kind)}, ${q(r.on)})`).join(",\n") + ";");
}
L.push(`
-- scope machinery (§7.5): every unit_code maps to its AP hierarchy path
INSERT INTO cctns_scope.station_scope (ps_cd, node_path) VALUES
${units.map((u) => `  (${q(u.code)}, ${q(u.path)})`).join(",\n")}
ON CONFLICT (ps_cd) DO UPDATE SET node_path = EXCLUDED.node_path;

-- row-level security (§7.4): kavach_query sees only rows of in-scope units
ALTER TABLE fixture_cctns_alt.case_register ENABLE ROW LEVEL SECURITY;
ALTER TABLE fixture_cctns_alt.case_party    ENABLE ROW LEVEL SECURITY;
ALTER TABLE fixture_cctns_alt.custody_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE fixture_cctns_alt.party         ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_scope ON fixture_cctns_alt.case_register FOR SELECT TO kavach_query USING (cctns_scope.in_scope(unit_code));
CREATE POLICY p_scope ON fixture_cctns_alt.case_party FOR SELECT TO kavach_query
  USING (EXISTS (SELECT 1 FROM fixture_cctns_alt.case_register r WHERE r.case_ref = case_party.case_ref));
CREATE POLICY p_scope ON fixture_cctns_alt.custody_event FOR SELECT TO kavach_query
  USING (EXISTS (SELECT 1 FROM fixture_cctns_alt.case_register r WHERE r.case_ref = custody_event.case_ref));
CREATE POLICY p_scope ON fixture_cctns_alt.party FOR SELECT TO kavach_query
  USING (EXISTS (SELECT 1 FROM fixture_cctns_alt.case_party cp JOIN fixture_cctns_alt.case_register r ON r.case_ref = cp.case_ref
                  WHERE cp.party_ref = party.party_ref));

-- grants (§7.3): discovery as kavach_query sees only fixture_cctns_alt
GRANT USAGE ON SCHEMA fixture_cctns_alt TO kavach_query;
GRANT SELECT ON ALL TABLES IN SCHEMA fixture_cctns_alt TO kavach_query;
REVOKE USAGE ON SCHEMA cctns FROM kavach_query;
COMMIT;
`);
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, L.join("\n"));
console.log(`wrote ${path.relative(ROOT, OUT)}: ${cases.length} cases, ${parties.length} parties, ${units.length} units, ${DISTRICTS.length} districts`);
