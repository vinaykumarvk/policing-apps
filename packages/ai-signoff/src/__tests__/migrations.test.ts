/** aiSignoffMigrations (LLD FR-012 §2, §3.1 byte-copy rule; kavach [001, 003], domain apps [001, 002, 003] from P12 — TC-054). */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { aiSignoffMigrations, aiSignoffMigrationSql, migratorDatabaseUrl, APP_IDS, AI_SIGNOFF_MIGRATIONS_DIR } from "../migrations";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

describe("aiSignoffMigrations", () => {
  for (const app of APP_IDS) {
    const expected =
      app === "kavach"
        ? ["001_ai_signoff.sql", "003_runtime_grants.sql"]
        : ["001_ai_signoff.sql", "002_ai_signoff_links.sql", "003_runtime_grants.sql", "004_signoff_rate_limit.sql"];
    it(`${app}: absolute paths of ${expected.map((f) => f.slice(0, 3)).join(", ")}, in order, all present (TC-054)`, () => {
      const files = aiSignoffMigrations(app);
      expect(files.map((f) => path.basename(f))).toEqual(expected);
      for (const f of files) {
        expect(path.isAbsolute(f)).toBe(true);
        expect(existsSync(f)).toBe(true);
      }
    });
  }

  it("rejects an unknown app", () => {
    expect(() => aiSignoffMigrations("nope" as never)).toThrow(/unknown app/);
  });

  it("001 is a byte copy of data-model/schema-ai-signoff.sql (FR-012 §3.1 cmp check)", () => {
    const shipped = readFileSync(path.join(AI_SIGNOFF_MIGRATIONS_DIR, "001_ai_signoff.sql"));
    const source = readFileSync(path.join(REPO_ROOT, "docs/spec/ap-kavach/data-model/schema-ai-signoff.sql"));
    expect(shipped.equals(source)).toBe(true);
  });

  it("002 is a byte copy of data-model/schema-ai-signoff-links.sql (P12-X1)", () => {
    const shipped = readFileSync(path.join(AI_SIGNOFF_MIGRATIONS_DIR, "002_ai_signoff_links.sql"));
    const source = readFileSync(path.join(REPO_ROOT, "docs/spec/ap-kavach/data-model/schema-ai-signoff-links.sql"));
    expect(shipped.equals(source)).toBe(true);
  });

  it("002 per app = common section + the app's own section only (verify.sh split)", () => {
    const f = path.join(AI_SIGNOFF_MIGRATIONS_DIR, "002_ai_signoff_links.sql");
    const sql = readFileSync(f, "utf8");
    const dop = aiSignoffMigrationSql("dopams", f, sql);
    const fo = aiSignoffMigrationSql("forensic", f, sql);
    const sm = aiSignoffMigrationSql("social-media", f, sql);
    for (const s of [dop, fo, sm]) expect(s).toMatch(/CREATE TABLE IF NOT EXISTS ai_output_use/);
    expect(dop).toMatch(/ON unocross_draft/);
    expect(dop).not.toMatch(/ON ai_finding|ON report_instance/);
    expect(fo).toMatch(/ON ai_finding/);
    expect(fo).not.toMatch(/ON unocross_draft|ON report_instance/);
    expect(sm).toMatch(/ON report_instance/);
    expect(sm).not.toMatch(/ON unocross_draft|ON ai_finding/);
    expect(aiSignoffMigrationSql("dopams", "/x/001_ai_signoff.sql", "SELECT 1")).toBe("SELECT 1");
    expect(() => aiSignoffMigrationSql("kavach", f, sql)).toThrow(/kavach/);
  });

  it("003 creates ai_signoff_runtime and never grants DELETE/TRUNCATE/TRIGGER/REFERENCES (FR-012 §3.2)", () => {
    const sql = readFileSync(path.join(AI_SIGNOFF_MIGRATIONS_DIR, "003_runtime_grants.sql"), "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n");
    expect(sql).toMatch(/CREATE ROLE ai_signoff_runtime NOLOGIN/);
    expect(sql).not.toMatch(/GRANT[^;]*\b(DELETE|TRUNCATE|TRIGGER|REFERENCES)\b/i);
    expect(sql).not.toMatch(/ai_output_use/);
  });
});

describe("migratorDatabaseUrl (FR-015 WP-6 Runners, env A-8)", () => {
  it("prefers <PREFIX>_MIGRATOR_DATABASE_URL, then <PREFIX>_DATABASE_URL, then DATABASE_URL", () => {
    const env = { DOPAMS_MIGRATOR_DATABASE_URL: "m", DOPAMS_DATABASE_URL: "r", DATABASE_URL: "d" };
    expect(migratorDatabaseUrl("DOPAMS", env)).toBe("m");
    expect(migratorDatabaseUrl("DOPAMS", { ...env, DOPAMS_MIGRATOR_DATABASE_URL: "" })).toBe("r");
    expect(migratorDatabaseUrl("DOPAMS", { DATABASE_URL: "d" })).toBe("d");
    expect(migratorDatabaseUrl("SM", {})).toBeUndefined();
  });
});
