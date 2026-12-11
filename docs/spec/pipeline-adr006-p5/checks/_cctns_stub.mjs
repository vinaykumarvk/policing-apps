#!/usr/bin/env node
// Oracle-owned CCTNS stub for P5-02 (the external CCTNS API contract: apps/cctns-simulator/src/routes/changes.ts,
// routes/firs.ts, oauth/routes.ts, plus the D-P5-2 scope cctns.person.identifiers.read).
// Serves a fixed change feed on two real stations of apps/cctns-simulator/data/ap-hierarchy.json and FIR detail with
// persons. mobile_no / uid_no appear unmasked only when the token was issued with cctns.person.identifiers.read.
// Prints PORT=, LAST_SEQ=, EXPECT_FIRS=<id:ver,...>, then PERSONS_FILE=<json path> (the oracle's expected observations).
//   node _cctns_stub.mjs     (listens on 0.0.0.0, random port; containers reach it via host.docker.internal)
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const H = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/cctns-simulator/data/ap-hierarchy.json"), "utf8")).nodes;
const stations = H.filter((n) => n.cctns_ps_cd && n.level === "POLICE_STATION");
const PS_A = stations[0];
const PS_B = stations.find((n) => n.path.split(".")[2] !== PS_A.path.split(".")[2]); // another district
const IDENT = "cctns.person.identifiers.read";
const KNOWN = ["cctns.fir.read", "cctns.person.read", "cctns.changes.read", IDENT];

const BASE = Date.now();
const FEED = [
  { change_seq: 101, fir_id: 700001, ps_cd: PS_A.cctns_ps_cd, fir_reg_num: `${PS_A.cctns_ps_cd}/2026/7001`, record_version: 1, change_type: "INSERT" },
  { change_seq: 102, fir_id: 700002, ps_cd: PS_B.cctns_ps_cd, fir_reg_num: `${PS_B.cctns_ps_cd}/2026/7002`, record_version: 1, change_type: "INSERT" },
  { change_seq: 103, fir_id: 700001, ps_cd: PS_A.cctns_ps_cd, fir_reg_num: `${PS_A.cctns_ps_cd}/2026/7001`, record_version: 2, change_type: "UPDATE" },
].map((c, i) => ({ ...c, changed_at: new Date(BASE - (3 - i) * 1000).toISOString() }));

// Synthetic persons. Raw values below are what must NEVER appear in an envelope, log or table (G-P5-008).
const PERSONS = {
  700001: [
    { person_id: 9100001, name_en: "Ravi  Kumar Reddy", age_yrs: 34, gender_cd: "M", role_cd: "ACC", mobile_no: "+91 98765 43210", uid_no: "234567890123" },
    { person_id: 9100002, name_en: "Sita Devi", age_yrs: 41, gender_cd: "F", role_cd: "ACC", mobile_no: "09123456789", uid_no: null },
    { person_id: 9100003, name_en: "Lakshmi Prasanna", age_yrs: 29, gender_cd: "F", role_cd: "VIC", mobile_no: "9988776655", uid_no: "345678901234" },
    { person_id: 9100004, name_en: "Gopal Rao", age_yrs: 52, gender_cd: "M", role_cd: "COMP", mobile_no: "9876501234", uid_no: null },
  ],
  700002: [
    { person_id: 9100005, name_en: "Md. Abdul Rahim", age_yrs: null, gender_cd: "M", role_cd: "ACC", mobile_no: "12345", uid_no: "012345678901" },
    { person_id: 9100006, name_en: "Venkata Swamy", age_yrs: 60, gender_cd: "M", role_cd: "WIT", mobile_no: "9000012345", uid_no: null },
  ],
};
const tokens = new Map(); // token -> scopes
let n = 0;
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((r) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => r(b)); });
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "POST" && u.pathname === "/cctns/v1/oauth/token") {
    if (!/^Basic /.test(req.headers.authorization ?? "")) return json(res, 401, { error: "invalid_client" });
    const form = new URLSearchParams(await readBody(req));
    const asked = (form.get("scope") ?? "").trim();
    const scopes = asked ? [...new Set(asked.split(/\s+/))] : ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"];
    if (!scopes.every((s) => KNOWN.includes(s))) return json(res, 400, { error: "invalid_scope" });
    const t = `stub-${process.pid}-${++n}`; tokens.set(t, scopes);
    process.stderr.write(`token scopes=${scopes.join(",")}\n`);
    return json(res, 200, { access_token: t, token_type: "Bearer", expires_in: 3600, scope: scopes.join(" ") });
  }
  const tok = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  const scopes = tok ? tokens.get(tok) : undefined;
  if (!scopes) return json(res, 401, { error: { code: "UNAUTHORIZED" } });
  if (req.method === "GET" && u.pathname === "/cctns/v1/changes") {
    const after = Number(u.searchParams.get("after") ?? "0"), limit = Number(u.searchParams.get("limit") ?? "500");
    const rest = FEED.filter((c) => c.change_seq > after);
    const items = rest.slice(0, limit);
    process.stderr.write(`changes after=${after} -> ${items.length}\n`);
    return json(res, 200, { items, next_after: items.length ? items[items.length - 1].change_seq : after, has_more: rest.length > limit, watermark: FEED[FEED.length - 1].change_seq });
  }
  const m = /^\/cctns\/v1\/firs\/(\d+)$/.exec(u.pathname);
  if (req.method === "GET" && m) {
    const id = Number(m[1]); const last = [...FEED].reverse().find((c) => c.fir_id === id);
    if (!last) return json(res, 404, { error: { code: "NOT_FOUND" } });
    const full = scopes.includes(IDENT);
    process.stderr.write(`fir ${id} identifiers=${full}\n`);
    const st = last.ps_cd === PS_A.cctns_ps_cd ? PS_A : PS_B;
    return json(res, 200, {
      fir: { fir_id: id, fir_reg_num: last.fir_reg_num, ps_cd: last.ps_cd, fir_reg_dt: last.changed_at, occ_lat: null, occ_long: null, occ_geo_prec_cd: "N",
        brief_facts: "synthetic", fir_status_cd: "UI", record_version: last.record_version, updated_dt: last.changed_at },
      station: { ps_cd: last.ps_cd, dist_cd: st.parent_code, ps_name_en: st.name_en, ps_lat: null, ps_long: null },
      crime_details: null, act_sections: [], arrests: [], seizures: [], final_reports: [], disposals: [],
      persons: PERSONS[id].map((p) => {
        const { mobile_no, uid_no, ...rest } = p;
        return { ...rest, name_te: null, dist_cd: null, uid_no_masked: uid_no ? uid_no.slice(-4) : null, mobile_no_masked: mobile_no ? mobile_no.slice(-4) : null,
          ...(full ? { mobile_no, uid_no } : {}) };
      }),
    });
  }
  return json(res, 404, { error: { code: "NOT_FOUND" } });
});
srv.listen(0, "0.0.0.0", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "adr006-p5-stub-")), "persons.json");
  fs.writeFileSync(f, JSON.stringify({ feed: FEED, persons: PERSONS, stations: { [PS_A.cctns_ps_cd]: PS_A.path, [PS_B.cctns_ps_cd]: PS_B.path } }));
  console.log(`PORT=${srv.address().port}`);
  console.log(`LAST_SEQ=${FEED[FEED.length - 1].change_seq}`);
  console.log(`EXPECT_FIRS=${FEED.map((c) => `${c.fir_id}:${c.record_version}`).join(",")}`);
  console.log(`PERSONS_FILE=${f}`);
});
