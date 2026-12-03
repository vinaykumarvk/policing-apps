/**
 * legacyStateRegistry helpers (LLD FR-012 §4.9; companion FR-012-legacy §4.2 "startup check"; SU-AI-SIGNOFF v6).
 * signOffAndApply looks the subject table up BEFORE any insert (absent → INTERNAL_ERROR); the startup check makes a
 * process with an incomplete registry exit before it serves a request.
 */
import type { Pool } from "pg";
import type { AppId } from "./migrations";
import type { LegacyStateHandler, LegacyStateRegistry } from "./types";

/** Own-property lookup only (no prototype keys such as "constructor" / "__proto__"). */
export function lookupHandler(registry: LegacyStateRegistry, table: string): LegacyStateHandler | "NO_LEGACY_STATE" | undefined {
  if (!registry || !Object.prototype.hasOwnProperty.call(registry, table)) return undefined;
  const v = registry[table];
  if (v === "NO_LEGACY_STATE") return v;
  if (v && typeof v === "object" && typeof (v as LegacyStateHandler).apply === "function") return v;
  return undefined;
}

/**
 * kavach: every registry value must be 'NO_LEGACY_STATE' (the kavach DB has no trg_gate table). Domain apps: every table
 * carrying a trg_gate trigger must have a LegacyStateHandler. Violation → throws
 * Error('AI_SIGNOFF_REGISTRY_INCOMPLETE: <tables>') (a log text, not an API code; the process exits 1).
 */
export async function assertRegistryComplete(registry: LegacyStateRegistry, app: AppId, pool: Pick<Pool, "query">): Promise<void> {
  const r = await pool.query(
    `SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'trg_gate' AND NOT t.tgisinternal ORDER BY 1`,
  );
  const gated: string[] = r.rows.map((x: { relname: string }) => x.relname);
  const bad: string[] = [];
  if (app === "kavach") {
    for (const [table, v] of Object.entries(registry)) if (v !== "NO_LEGACY_STATE") bad.push(table);
    bad.push(...gated);
  } else {
    for (const table of gated) {
      const h = lookupHandler(registry, table);
      if (!h || h === "NO_LEGACY_STATE") bad.push(table);
    }
  }
  if (bad.length > 0) throw new Error(`AI_SIGNOFF_REGISTRY_INCOMPLETE: ${[...new Set(bad)].sort().join(", ")}`);
}
