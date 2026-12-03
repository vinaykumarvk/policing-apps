// TS-FR004-UNIT-02 — SU-SQL-VALIDATOR, table-driven (lld/FR-004-tests.md TC-004-14..28; AT-FR004-05..08, AT-FR002-12).
// Pure unit: the real PostgreSQL 16 parser (libpg-query), the cctns policy of D-SIM (17 relations), no database.
import { beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_FUNCTIONS } from "../src/query/sql-functions";
import { initSqlParser, validateGeneratedSql, wrapForExecution, SQL_MAX_LENGTH, type SqlValidationPolicy } from "../src/query/sql-validator";

const TABLES = [
  "t_appeal", "t_arrest", "t_court_disposal", "t_crime_details", "t_fir_act_section", "t_fir_person", "t_fir_registration",
  "t_final_report", "t_person", "t_property_seizure", "m_act", "m_court", "m_crime_head", "m_district", "m_police_station",
  "m_section", "m_state",
].map((t) => `cctns.${t}`);

const policy: SqlValidationPolicy = { allowedSchemas: ["cctns"], allowedTables: TABLES, allowedFunctions: [...ALLOWED_FUNCTIONS], maxLength: SQL_MAX_LENGTH };
const v = (sql: string) => validateGeneratedSql(sql, policy);

beforeAll(async () => {
  await initSqlParser();
});

describe("TS-FR004-UNIT-02 SQL validator", () => {
  it("TC-004-14 plain count is ok with its table", () => {
    expect(v("SELECT count(*) FROM cctns.t_fir_registration")).toEqual({ ok: true, normalizedSql: "SELECT count(*) FROM cctns.t_fir_registration", tables: ["cctns.t_fir_registration"] });
  });

  it("TC-004-15 CTE name may be unqualified", () => {
    const r = v("WITH x AS (SELECT ps_cd FROM cctns.t_fir_registration) SELECT count(*) FROM x");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.tables).toEqual(["cctns.t_fir_registration"]);
  });

  it("TC-004-16 two statements → MULTI_STATEMENT (AT-FR004-05)", () => {
    expect(v("SELECT 1; DROP TABLE cctns.t_person")).toMatchObject({ ok: false, reason: "MULTI_STATEMENT", repairable: false });
  });

  it.each([
    "DELETE FROM cctns.t_person",
    "UPDATE cctns.t_person SET name_en = 'x'",
    "INSERT INTO cctns.t_person (name_en) VALUES ('x')",
    "CREATE TABLE tmp_x AS SELECT 1",
    "SET ROLE kavach_scope_binder",
    "COPY cctns.t_person TO STDOUT",
    "EXPLAIN SELECT 1",
    "BEGIN",
    "MERGE INTO cctns.t_person p USING cctns.t_person q ON p.person_id = q.person_id WHEN MATCHED THEN DELETE",
    "CALL cctns_scope.bind_scope(ARRAY['ap']::ltree[])",
    "DO $$ BEGIN PERFORM 1; END $$",
    "SHOW search_path",
    "RESET ROLE",
  ])("TC-004-17 %s → NOT_SELECT (AT-FR004-05)", (sql) => {
    expect(v(sql)).toMatchObject({ ok: false, reason: "NOT_SELECT", repairable: false });
  });

  it.each([
    ["SELECT * INTO tmp_x FROM cctns.m_state", "SELECT INTO"],
    ["SELECT * FROM cctns.m_state FOR UPDATE", "FOR UPDATE/SHARE"],
    ["SELECT * FROM (SELECT * FROM cctns.m_state FOR SHARE) s", "FOR UPDATE/SHARE"],
    ["WITH d AS (DELETE FROM cctns.t_person RETURNING 1) SELECT * FROM d", "data-modifying CTE"],
    ["WITH u AS (UPDATE cctns.t_person SET age_yrs = 1 RETURNING 1) SELECT count(*) FROM u", "data-modifying CTE"],
  ])("TC-004-18 %s → NOT_SELECT", (sql, detail) => {
    expect(v(sql)).toMatchObject({ ok: false, reason: "NOT_SELECT", detail });
  });

  it.each([
    "SELECT set_config('cctns.scope','ap',true)",
    "SELECT current_setting('role')",
    "SELECT pg_sleep(20)",
    "SELECT cctns_scope.bind_scope(ARRAY['ap']::ltree[])",
    "SELECT cctns_scope.in_scope('28140001')",
    "SELECT pg_catalog.pg_read_file('x')",
    "SELECT dblink('x','y')",
    "SELECT * FROM pg_ls_dir('.')",
    "SELECT lo_import('/etc/passwd')",
    "SELECT count(*) FROM cctns.t_fir_registration WHERE pg_sleep(1) IS NULL",
    "SELECT xmlelement(name x, 'a')",
    "SELECT * FROM cctns.t_fir_registration TABLESAMPLE SYSTEM (10)",
    "SELECT 1 FROM cctns.m_state WHERE 1 OPERATOR(public.=) 1",
    "SELECT public.count(*) FROM cctns.m_state",
    "SELECT * FROM xmltable('/a' PASSING '<a/>' COLUMNS x int)",
  ])("TC-004-19 %s → DISALLOWED_FUNCTION (AT-FR004-06)", (sql) => {
    expect(v(sql)).toMatchObject({ ok: false, reason: "DISALLOWED_FUNCTION", repairable: false });
  });

  it.each([
    "SELECT * FROM cctns_truth.hotspot",
    "SELECT * FROM pg_catalog.pg_authid",
    "SELECT * FROM information_schema.tables",
    "SELECT * FROM cctns_scope.txn_scope",
    "SELECT * FROM cctns_outbox.fir_change",
    "SELECT * FROM cctns_api.oauth_client",
    "SELECT count(*) FROM cctns.t_fir_registration f WHERE EXISTS (SELECT 1 FROM cctns_truth.hotspot h)",
    "SELECT * FROM otherdb.cctns.t_person",
  ])("TC-004-20 %s → DISALLOWED_SCHEMA, not repairable (AT-FR004-07, AT-FR002-12)", (sql) => {
    expect(v(sql)).toMatchObject({ ok: false, reason: "DISALLOWED_SCHEMA", repairable: false });
  });

  it("TC-004-21 unqualified table → DISALLOWED_SCHEMA, repairable", () => {
    expect(v("SELECT * FROM t_fir_registration")).toMatchObject({ ok: false, reason: "DISALLOWED_SCHEMA", repairable: true });
    // pg_authid unqualified would resolve through search_path: still never allowed
    expect(v("SELECT * FROM pg_authid")).toMatchObject({ ok: false, reason: "DISALLOWED_SCHEMA" });
  });

  it("TC-004-22 unknown table in an allowed schema → DISALLOWED_TABLE", () => {
    expect(v("SELECT * FROM cctns.not_a_table")).toMatchObject({ ok: false, reason: "DISALLOWED_TABLE", repairable: false });
  });

  it.each(["SELECT 1 /* ; DROP TABLE x */", "SELECT 1 -- ; DELETE FROM cctns.t_person"])("TC-004-23 comment tricks %s → ok", (sql) => {
    expect(v(sql).ok).toBe(true);
  });

  it("TC-004-24 keyword inside a literal is not rejected (AT-FR004-08)", () => {
    const r = v("SELECT count(*) FROM cctns.t_fir_registration WHERE brief_facts ILIKE '%drop table%'");
    expect(r.ok).toBe(true);
    expect(v("SELECT count(*) FROM cctns.t_fir_registration WHERE brief_facts ILIKE '%; delete from cctns.t_person; --%'").ok).toBe(true);
  });

  it("TC-004-25 parameters, unparsable, too long, empty → PARSE_ERROR (repairable only when unparsable)", () => {
    expect(v("SELECT $1")).toMatchObject({ ok: false, reason: "PARSE_ERROR", repairable: false });
    expect(v("SELEC 1")).toMatchObject({ ok: false, reason: "PARSE_ERROR", repairable: true });
    expect(v(`SELECT '${"x".repeat(SQL_MAX_LENGTH)}'`)).toMatchObject({ ok: false, reason: "PARSE_ERROR", repairable: false, detail: "too long" });
    expect(v("")).toMatchObject({ ok: false, reason: "PARSE_ERROR", repairable: false });
    expect(v("   ;  ")).toMatchObject({ ok: false, reason: "PARSE_ERROR", repairable: false });
  });

  it("TC-004-26 every allow-listed function once; trim accepted as btrim", () => {
    const uses: Record<string, string> = {
      count: "count(*)", sum: "sum(property_value)", avg: "avg(property_value)", min: "min(property_value)", max: "max(property_value)",
      date_trunc: "date_trunc('month', now())", extract: "extract(year FROM now())", date_part: "date_part('year', now())",
      round: "round(1.234, 2)", to_char: "to_char(now(), 'YYYY')", to_date: "to_date('2024-01-01', 'YYYY-MM-DD')", now: "now()",
      lower: "lower('A')", upper: "upper('a')", btrim: "btrim(' a ')", ltrim: "ltrim(' a')", rtrim: "rtrim('a ')", length: "length('a')",
      substring: "substring('abc', 1, 2)", concat: "concat('a', 'b')", abs: "abs(-1)", ceil: "ceil(1.2)", floor: "floor(1.2)",
      string_agg: "string_agg(crime_head_cd, ',')", array_agg: "array_agg(crime_head_cd)", row_number: "row_number() OVER ()",
      rank: "rank() OVER (ORDER BY 1)", dense_rank: "dense_rank() OVER (ORDER BY 1)", lag: "lag(1) OVER (ORDER BY 1)",
      lead: "lead(1) OVER (ORDER BY 1)", percentile_cont: "percentile_cont(0.5) WITHIN GROUP (ORDER BY property_value)",
      stddev: "stddev(property_value)", age: "age(now())",
    };
    expect(Object.keys(uses).sort()).toEqual([...ALLOWED_FUNCTIONS].sort());
    for (const [name, expr] of Object.entries(uses)) {
      const r = v(`SELECT ${expr} AS x FROM cctns.t_crime_details GROUP BY crime_head_cd`);
      expect(r.ok, `${name}: ${JSON.stringify(r)}`).toBe(true);
    }
    expect(v("SELECT trim(both ' ' FROM ' a ') AS x, coalesce(NULL, 1), nullif(1, 2), greatest(1, 2), least(1, 2)").ok).toBe(true);
    expect(v("SELECT substring('abc' FROM 1 FOR 2), extract(dow FROM now()), current_date").ok).toBe(true);
  });

  it("TC-004-27 normalizedSql strips the trailing semicolon and whitespace", () => {
    expect(v("SELECT 1;  ")).toMatchObject({ ok: true, normalizedSql: "SELECT 1" });
    expect(v("\n  SELECT 'తెలుగు' AS t;\n")).toMatchObject({ ok: true, normalizedSql: "SELECT 'తెలుగు' AS t" });
  });

  it("TC-004-28 the wrapped form re-validates as ONE SelectStmt even after a trailing line comment", () => {
    const inner = v("SELECT 1 -- c");
    expect(inner.ok).toBe(true);
    const wrapped = wrapForExecution(inner.ok ? inner.normalizedSql : "");
    expect(wrapped).toContain("\n) AS q LIMIT 201");
    expect(v(wrapped).ok).toBe(true);
    // a statement smuggled after the comment cannot survive the wrapper either
    expect(v(wrapForExecution("SELECT 1 -- c\n; DELETE FROM cctns.t_person")).ok).toBe(false);
  });

  it("security review F1: a CTE name is visible only where PostgreSQL sees it — never whitelists a catalog relation", () => {
    for (const sql of [
      "WITH pg_settings AS (SELECT * FROM pg_settings) SELECT name, setting FROM pg_settings", // own body, not recursive
      "SELECT * FROM (WITH pg_proc AS (SELECT 1) SELECT 1) s, pg_proc", // outside the declaring sub-query
      "WITH a AS (SELECT * FROM b), b AS (SELECT 1) SELECT * FROM a", // a later sibling is not visible to an earlier one
      "SELECT (SELECT count(*) FROM pg_roles) FROM (WITH pg_roles AS (SELECT 1) SELECT 1) x",
    ]) {
      expect(v(sql), sql).toMatchObject({ ok: false, reason: "DISALLOWED_SCHEMA" });
    }
    for (const sql of [
      "WITH a AS (SELECT ps_cd FROM cctns.t_fir_registration), b AS (SELECT * FROM a) SELECT count(*) FROM b",
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r",
      "WITH x AS (SELECT 1 AS n) SELECT n FROM x UNION ALL SELECT n FROM x",
      "WITH x AS (SELECT 1 AS n) SELECT (SELECT max(n) FROM x) AS m",
    ]) {
      expect(v(sql).ok, sql).toBe(true);
    }
  });

  it("unwrapped relation / function messages are still checked (defence in depth)", () => {
    expect(v("SELECT * FROM cctns.t_fir_registration f JOIN LATERAL (SELECT * FROM cctns_scope.txn_scope) t ON true")).toMatchObject({ ok: false, reason: "DISALLOWED_SCHEMA" });
    expect(v("SELECT (SELECT max(x) FROM (SELECT current_setting('is_superuser') AS x) s)")).toMatchObject({ ok: false, reason: "DISALLOWED_FUNCTION" });
  });
});
