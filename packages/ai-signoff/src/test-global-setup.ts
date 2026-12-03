/**
 * vitest globalSetup (TH-DB-READY copy) for the @puda/ai-signoff DB-level cases.
 *
 * The test databases are the domain test databases of TS-FR001-INT-01 — DOPAMS_DATABASE_URL, FORENSIC_DATABASE_URL,
 * SM_DATABASE_URL (env-contract) — built by each app's migrate script (app → shared → ai-signoff 001/003 →
 * migrations-grants/grants.sql) and connected as the owner/superuser (LLD FR-012 §3.2: "Test databases run as the
 * owner, so tests that assert denials connect as a dedicated non-owner login created in test setup").
 *
 * Each DB case (src/__tests__/db.test.ts) runs in ONE transaction that is always rolled back: it applies
 * deploy/db-roles/bootstrap.sql (logins + ownership transfer, as the DBA), re-applies grants.sql, then
 * SET LOCAL ROLE <prefix>_api / <prefix>_migrator and probes. Nothing persists — no role, no ownership change.
 *
 * DB_READY per app: the URL is set, the host is local, the database name is the canonical one (grants.sql refuses
 * any other), the login is a superuser (needed for bootstrap and SET ROLE), and the gate tables exist.
 */
import type { GlobalSetupContext } from "vitest/node";
import pg from "pg";

export interface AppDb {
  app: "dopams" | "forensic" | "social-media";
  db: string;
  envName: string;
  rolePrefix: string; // dopams / forensic / sm
  url: string;
  ready: boolean;
  reason: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    gateDbs: AppDb[];
    /** P11: throwaway kavach-shaped gate DB (001 + 003) in a fresh local container — FAIL (never skip) when not ready */
    gateKavach: import("./__tests__/gate-db").GateDb;
  }
}

const APPS: Pick<AppDb, "app" | "db" | "envName" | "rolePrefix">[] = [
  { app: "dopams", db: "dopams", envName: "DOPAMS_DATABASE_URL", rolePrefix: "dopams" },
  { app: "forensic", db: "forensic", envName: "FORENSIC_DATABASE_URL", rolePrefix: "forensic" },
  { app: "social-media", db: "social_media", envName: "SM_DATABASE_URL", rolePrefix: "sm" },
];

function urlFor(envName: string): string | undefined {
  switch (envName) {
    case "DOPAMS_DATABASE_URL":
      return process.env.DOPAMS_DATABASE_URL;
    case "FORENSIC_DATABASE_URL":
      return process.env.FORENSIC_DATABASE_URL;
    default:
      return process.env.SM_DATABASE_URL;
  }
}

async function probe(spec: (typeof APPS)[number]): Promise<AppDb> {
  const url = urlFor(spec.envName) ?? "";
  const out: AppDb = { ...spec, url, ready: false, reason: "" };
  if (!url) return { ...out, reason: `${spec.envName} not set` };
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    return { ...out, reason: `${spec.envName} is not a local server (throwaway test DBs only)` };
  }
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await c.connect();
    const r = await c.query(
      `SELECT current_database() AS db, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
              to_regclass('public.ai_output') IS NOT NULL AS gate`,
    );
    const row = r.rows[0];
    if (row.db !== spec.db) return { ...out, reason: `${spec.envName} database is '${row.db}', expected '${spec.db}'` };
    if (!row.su) return { ...out, reason: `${spec.envName} login is not a superuser (bootstrap / SET ROLE need one)` };
    if (!row.gate) return { ...out, reason: `${spec.db} has no ai_output: run the app migrate script first` };
    return { ...out, ready: true };
  } catch (e) {
    return { ...out, reason: `${spec.envName}: ${(e as Error).message}` };
  } finally {
    await c.end().catch(() => undefined);
  }
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => Promise<void>> {
  const dbs = await Promise.all(APPS.map(probe));
  for (const d of dbs) if (!d.ready) console.log(`[ai-signoff test-global-setup] ${d.db}: ${d.reason}`);
  const ready = dbs.every((d) => d.ready);
  console.log(`[test-global-setup] database ${ready ? "ready: DB-backed tests will run" : "not available: DB-backed tests will skip"}`);
  provide("gateDbs", dbs);

  // P11 (LLD FR-012-tests "DB fixtures"): kavach-shaped gate DB, built fresh per run (TH-DB-READY: FAIL when absent)
  const gate = await import("./__tests__/gate-db");
  let gateDb: import("./__tests__/gate-db").GateDb;
  try {
    gateDb = await gate.startGateDb();
  } catch (e) {
    gateDb = { ready: false, reason: (e as Error).message, ownerUrl: "", runtimeUrl: "", adminBase: "" };
  }
  console.log(
    `[test-global-setup] gate DB (${gate.GATE_CONTAINER}) ${gateDb.ready ? "ready: P11 gate tests will run" : `NOT available (${gateDb.reason}): P11 gate tests will FAIL`}`,
  );
  provide("gateKavach", gateDb);
  return async () => {
    try {
      gate.removeGateContainer();
    } catch {
      // already gone
    }
  };
}
