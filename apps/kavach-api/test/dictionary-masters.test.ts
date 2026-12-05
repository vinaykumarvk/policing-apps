/**
 * PPB-001 repair S1 (LLD FR-004 AM-PPB001-5): only allow-listed code masters give rows / allow-terms, and person-like
 * master columns never become allow-terms. Pure (no DB).
 */
import { describe, expect, it } from "vitest";
import { allowTermsOf, DEFAULT_MASTER_TABLES, type DictTable } from "../src/query/dictionary";
import { loadConfig } from "../src/config";

const master = (name: string, codeRows: Record<string, unknown>[]): DictTable => ({
  schema: "cctns", name, qualified: `cctns.${name}`, comment: null, isMaster: true, rlsEnabled: false,
  columns: Object.keys(codeRows[0]).map((c) => ({ name: c, type: "text", nullable: true, comment: null })), foreignKeys: [], codeRows,
});

describe("S1 dictionary masters", () => {
  it("person-like master columns are not allow-terms; code values are", () => {
    const terms = allowTermsOf([master("m_police_station", [{ ps_cd: "1001", ps_name_en: "Guntur Urban PS", sho_name: "Gollapudi Srirangam", officer_incharge: "Bommidala Yesepu" }])]);
    expect(terms).toContain("guntur urban ps");
    expect(terms).not.toContain("gollapudi srirangam");
    expect(terms).not.toContain("bommidala yesepu");
  });

  it("the default master list is explicit (cctns code masters + the ALT_SCHEMA fixture)", () => {
    expect(DEFAULT_MASTER_TABLES).toContain("cctns.m_district");
    expect(DEFAULT_MASTER_TABLES).not.toContain("cctns.t_person");
  });

  it("KAVACH_DICT_MASTER_TABLES overrides the list", () => {
    const base = { KAVACH_DATABASE_URL: "postgres://u:p@localhost/k", CCTNS_QUERY_DATABASE_URL: "postgres://u:p@localhost/c", NODE_ENV: "test" };
    expect(loadConfig({ ...base, KAVACH_DICT_MASTER_TABLES: " cctns.m_district , cctns.m_state " } as NodeJS.ProcessEnv).dictionaryMasterTables).toEqual(["cctns.m_district", "cctns.m_state"]);
    expect(loadConfig(base as NodeJS.ProcessEnv).dictionaryMasterTables).toBeUndefined();
  });
});
