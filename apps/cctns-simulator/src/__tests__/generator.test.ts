/**
 * TS-FR002-UNIT-01 — FR-002-tests TC-005..TC-010, TC-017, TC-029..TC-031; AT-FR002-01/03/05/06/07/16 (as far as
 * they agree with the LLD; contradictions are listed in docs/reviews/P03-escalation.md).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { main as genMain } from "../../scripts/generate";
import { dumpCanonical } from "../../scripts/dump-canonical";
import { runMigrations } from "../../scripts/migrate";
import { DbUrls, freshDb, q } from "./helpers";

const APP = path.resolve(__dirname, "../..");
const GOLDEN = path.join(APP, "test/fixtures/golden-seed-42-firs-1000.sha256");
const tmp = () => mkdtempSync(path.join(tmpdir(), "cctns-gen-"));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const quiet = { out: () => undefined, err: () => undefined };

async function dry(seed: number, firs: number, profile = "train"): Promise<string> {
  const dir = tmp();
  const code = await genMain(["--seed", String(seed), "--firs", String(firs), "--profile", profile, "--dry-run", "--out", dir], quiet);
  expect(code).toBe(0);
  return readFileSync(path.join(dir, "MANIFEST.sha256"), "utf8");
}

/** Golden comparison that fails loudly naming both hashes (AT-FR002-06). */
export function assertGolden(manifest: string, golden: string): void {
  if (manifest !== golden) throw new Error(`golden mismatch: generated manifest sha256 ${sha(manifest)} != golden ${sha(golden)}`);
}

async function runCli(args: string[]): Promise<{ code: number; err: string; out: string }> {
  let err = "";
  let out = "";
  const code = await genMain(args, { out: (s) => (out += s + "\n"), err: (s) => (err += s + "\n") });
  return { code, err, out };
}

describe("generator determinism (AC-002-3)", () => {
  it("TC-005 seed 42 / 1000 dry run twice: identical manifests, equal to the committed golden file", async () => {
    const a = await dry(42, 1000);
    const b = await dry(42, 1000);
    expect(a).toBe(b);
    assertGolden(a, readFileSync(GOLDEN, "utf8"));
  });

  it("AT-FR002-06 a corrupted golden hash fails loudly naming both hashes", async () => {
    const golden = readFileSync(GOLDEN, "utf8");
    const i = golden.indexOf(" ") - 1;
    const altered = golden.slice(0, i) + (golden[i] === "0" ? "1" : "0") + golden.slice(i + 1);
    const a = await dry(42, 1000);
    expect(() => assertGolden(a, altered)).toThrow(new RegExp(`${sha(a)}.*${sha(altered)}`));
  });

  it("TC-006 seed 43 differs from seed 42", async () => {
    expect(await dry(43, 1000)).not.toBe(await dry(42, 1000));
  });

  it("TC-009 001_cctns_schema.sql is a byte copy of data-model/schema-cctns-sim.sql", () => {
    const a = readFileSync(path.join(APP, "migrations/001_cctns_schema.sql"));
    const b = readFileSync(path.resolve(APP, "../../docs/spec/ap-kavach/data-model/schema-cctns-sim.sql"));
    expect(sha(a.toString("binary"))).toBe(sha(b.toString("binary")));
  });

  it("TC-017 hierarchy file reproducible; 26 districts, 880-940 stations, path shape, 5-15 withheld", () => {
    const r = spawnSync("npx", ["tsx", "scripts/build-hierarchy.ts", "--check"], { cwd: APP, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const h = JSON.parse(readFileSync(path.join(APP, "data/ap-hierarchy.json"), "utf8"));
    const st = h.nodes.filter((n: any) => n.level === "POLICE_STATION");
    expect(h.nodes.filter((n: any) => n.level === "DISTRICT")).toHaveLength(26);
    expect(st.length).toBeGreaterThanOrEqual(880);
    expect(st.length).toBeLessThanOrEqual(940);
    for (const n of st) expect(n.path).toMatch(/^ap\.(rng|cpt)_[a-z]+\.dst_28\d{2}\.sdv_28\d{4}\.cir_28\d{6}\.ps_28\d{6}$/);
    const withheld = st.filter((n: any) => n.coords_withheld).length;
    expect(withheld).toBeGreaterThanOrEqual(5);
    expect(withheld).toBeLessThanOrEqual(15);
  });

  it("TC-030 invalid CLI arguments exit 2 naming the flag (AT-FR002-16 invalid runs write nothing)", async () => {
    expect(await runCli(["--seed", "42", "--firs", "10", "--profile", "train"])).toMatchObject({ code: 2, err: expect.stringContaining("ERROR: --firs") });
    expect(await runCli(["--seed", "42", "--firs", "-1", "--profile", "train"])).toMatchObject({ code: 2, err: expect.stringContaining("ERROR: --firs") });
    expect(await runCli(["--seed", "42", "--firs", "1000", "--profile", "test"])).toMatchObject({ code: 2, err: expect.stringContaining("ERROR: --profile") });
    expect(await runCli(["--seed", "42", "--firs", "1000", "--profile", "bogus"])).toMatchObject({ code: 2, err: expect.stringContaining("ERROR: --profile") });
    expect(await runCli(["--seed", "-1", "--firs", "1000", "--profile", "train"])).toMatchObject({ code: 2, err: expect.stringContaining("ERROR: --seed") });
  });

  it("TC-031 plan too dense (planted count > 0.8 N forced by a parameter override) exits 2", async () => {
    let err = "";
    const code = await genMain(["--seed", "42", "--firs", "1000", "--profile", "train", "--dry-run", "--out", tmp()], {
      out: () => undefined,
      err: (s) => (err += s),
      overrides: { hotspot_intensity_per_week: 1000 },
    });
    expect(code).toBe(2);
    expect(err).toContain("ERROR: --firs too small for planted structure");
  });
});

describe("generator against a database (TH-DB-READY)", () => {
  let db: DbUrls;
  beforeAll(async () => {
    db = await freshDb("generator");
  });

  it("TC-007 load seed 42 / 1000 then dump-canonical equals the dry-run manifest (AT-FR002-05)", async () => {
    // the CLI entry point with the migrator URL passed explicitly (same as CCTNS_SIM_MIGRATOR_DATABASE_URL)
    const code = await genMain(["--seed", "42", "--firs", "1000", "--profile", "train"], { ...quiet, migratorUrl: db.migrator });
    expect(code).toBe(0);
    const manifest = await dumpCanonical(db.migrator, tmp());
    expect(manifest).toBe(readFileSync(GOLDEN, "utf8"));
  });

  it("TC-008 26 districts, Telugu + English names, every district has >= 1 FIR (AT-FR002-03 first/third, AT-FR002-07)", async () => {
    expect((await q(db.migrator, "SELECT count(DISTINCT dist_cd)::int AS n FROM cctns.m_district"))[0].n).toBe(26);
    const bad = await q(db.migrator, "SELECT count(*) FILTER (WHERE name_te !~ '[ఀ-౿]')::int AS te, count(*) FILTER (WHERE name_en !~ '^[A-Za-z .]+$')::int AS en, count(*)::int AS n FROM cctns.t_person");
    expect(bad[0]).toMatchObject({ te: 0, en: 0 });
    expect(bad[0].n).toBeGreaterThan(0);
    const per = await q(db.migrator, "SELECT d.dist_cd, count(f.fir_id)::int AS n FROM cctns.m_district d LEFT JOIN cctns.m_police_station s ON s.dist_cd = d.dist_cd LEFT JOIN cctns.t_fir_registration f ON f.ps_cd = s.ps_cd GROUP BY d.dist_cd");
    expect(per.filter((r) => r.n < 1)).toEqual([]);
  });

  it("AT-FR002-01 cctns models IIF-1..7 with occurrence coordinates + precision and the masters incl. BNS/BNSS/IPC", async () => {
    const t = (await q(db.migrator, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'cctns'")).map((r) => r.table_name);
    for (const n of ["t_fir_registration", "t_crime_details", "t_person", "t_fir_person", "t_arrest", "t_property_seizure", "t_final_report", "t_court_disposal", "t_appeal", "m_district", "m_police_station", "m_act", "m_section"]) expect(t).toContain(n);
    const acts = (await q(db.migrator, "SELECT act_cd FROM cctns.m_act")).map((r) => r.act_cd);
    for (const a of ["BNS2023", "BNSS2023", "IPC1860"]) expect(acts).toContain(a);
    const cols = (await q(db.migrator, "SELECT column_name FROM information_schema.columns WHERE table_schema='cctns' AND table_name='t_fir_registration'")).map((r) => r.column_name);
    for (const c of ["occ_lat", "occ_long", "occ_geo_prec_cd"]) expect(cols).toContain(c);
  });

  it("TC-010 / TC-041 migrations are idempotent: second run applies 0, _migrations has 001-006", async () => {
    const lines: string[] = [];
    await runMigrations(db.migrator, (s) => lines.push(s));
    expect(lines).toContain("[MIGRATE] Applied 0 new migration(s)");
    const rows = await q(db.migrator, "SELECT filename FROM _migrations ORDER BY filename");
    expect(rows.map((r) => r.filename)).toEqual([
      "001_cctns_schema.sql", "002_fir_child_bump.sql", "003_data_dictionary_comments.sql", "004_outbox_txid.sql", "005_oauth_client.sql",
      "006_person_identifiers_scope.sql",
    ]);
  });

  it("TC-029 the same seed/profile again exits 3 and changes nothing", async () => {
    const before = await q(db.migrator, "SELECT (SELECT count(*) FROM cctns.t_fir_registration)::int AS f, (SELECT count(*) FROM cctns.t_person)::int AS p, (SELECT count(*) FROM cctns_outbox.fir_change)::int AS o");
    let err = "";
    const code = await genMain(["--seed", "42", "--firs", "1000", "--profile", "train"], { out: () => undefined, err: (s) => (err += s), migratorUrl: db.migrator });
    expect(code).toBe(3);
    expect(err).toContain("already exists");
    const after = await q(db.migrator, "SELECT (SELECT count(*) FROM cctns.t_fir_registration)::int AS f, (SELECT count(*) FROM cctns.t_person)::int AS p, (SELECT count(*) FROM cctns_outbox.fir_change)::int AS o");
    expect(after).toEqual(before);
  });
});
