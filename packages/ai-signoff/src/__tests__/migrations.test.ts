/** aiSignoffMigrations (LLD FR-012 §2, §3.1 byte-copy rule; phase P02 ships [001, 003] for every app). */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { aiSignoffMigrations, migratorDatabaseUrl, APP_IDS, AI_SIGNOFF_MIGRATIONS_DIR } from "../migrations";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

describe("aiSignoffMigrations", () => {
  for (const app of APP_IDS) {
    it(`${app}: absolute paths of 001 and 003, in order, all present`, () => {
      const files = aiSignoffMigrations(app);
      expect(files.map((f) => path.basename(f))).toEqual(["001_ai_signoff.sql", "003_runtime_grants.sql"]);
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
