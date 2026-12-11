/**
 * DB test helpers (TH-DB-READY). Each test file gets its own database inside the run's throwaway container:
 * CREATE DATABASE, scripts/bootstrap-roles.sql as superuser, migrate as cctns_sim_migrator (FR-002 §3.5), and
 * optionally D-SIM-1K (`--seed 42 --firs 1000 --profile train`) loaded as the owner.
 */
import { inject, expect } from "vitest";
import pg from "pg";
import { generate, GenResult } from "../generator";
import { loadRun } from "../generator/load";
import { hashSecret } from "../oauth/client-store";
import { buildServer } from "../server";
import type { SimConfig } from "../config";
import { parseFaultConfig } from "../faults";

export interface DbUrls {
  db: string;
  admin: string;
  migrator: string;
  api: string;
  query: string;
  truth: string;
}

export function requireDb(): void {
  expect(inject("DB_READY"), "DB_READY=false: the throwaway test database could not be started (see [test-global-setup] line)").toBe(true);
}

let cached1k: GenResult | null = null;
export function d1k(): GenResult {
  if (!cached1k) cached1k = generate({ seed: 42, firs: 1000, profile: "train" });
  return cached1k;
}

export async function freshDb(name: string, opts: { load1k?: boolean } = {}): Promise<DbUrls> {
  requireDb();
  const { urlsFor } = await import("../../scripts/local-env");
  const u = urlsFor("test");
  const db = `t_${name}`;
  const admin = new pg.Client({ connectionString: u.admin("postgres") });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); // throwaway test container only
    // copy of t_template (bootstrap-roles.sql + migrate 001-005 + grants, built once by the global setup);
    // the database ACL is not copied by TEMPLATE, so 001's REVOKE TEMPORARY … FROM PUBLIC is re-applied
    await admin.query(`CREATE DATABASE ${db} TEMPLATE t_template OWNER cctns_sim_migrator`);
    await admin.query(`REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
  } finally {
    await admin.end();
  }
  const urls = { db, admin: u.admin(db), migrator: u.migrator(db), api: u.api(db), query: u.query(db), truth: u.truth(db) };
  if (opts.load1k) await withClient(urls.migrator, (c) => loadRun(c, d1k()));
  return urls;
}

export async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
}

export async function q<T = any>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return withClient(url, async (c) => (await c.query(sql, params)).rows as T[]);
}

export const TEST_SECRET = "test-token-secret-0123456789abcdef-0123456789";
export const CLIENT_SECRETS = {
  "kavach-connector": "kc-secret-test-value",
  "contract-test": "ct-secret-test-value",
  "contract-test-limited": "ctl-secret-test-value",
  "identifiers-test": "it-secret-test-value",
} as const;
export const IDENTIFIERS_SCOPE = "cctns.person.identifiers.read";

export async function testClients() {
  return [
    { client_id: "kavach-connector", client_secret_hash: await hashSecret(CLIENT_SECRETS["kavach-connector"]), scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] as any },
    { client_id: "contract-test", client_secret_hash: await hashSecret(CLIENT_SECRETS["contract-test"]), scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] as any },
    { client_id: "contract-test-limited", client_secret_hash: await hashSecret(CLIENT_SECRETS["contract-test-limited"]), scopes: ["cctns.fir.read"] as any },
    // D-P5-2: the only test client registered with the identifiers scope
    {
      client_id: "identifiers-test",
      client_secret_hash: await hashSecret(CLIENT_SECRETS["identifiers-test"]),
      scopes: ["cctns.fir.read", "cctns.changes.read", IDENTIFIERS_SCOPE] as any,
    },
  ];
}

export async function testConfig(url: string, env: Record<string, string> = {}, clients?: SimConfig["clients"]): Promise<SimConfig> {
  return {
    databaseUrl: url,
    tokenSecret: TEST_SECRET,
    tokenTtlSeconds: 900,
    clients: clients ?? (await testClients()),
    faults: parseFaultConfig(env),
    port: 0,
    shutdownTimeoutMs: 1000,
  };
}

export async function testServer(url: string, extra: Partial<Parameters<typeof buildServer>[0]> & { env?: Record<string, string> } = {}) {
  const { env, ...rest } = extra;
  return buildServer({ config: await testConfig(url, env ?? {}), logger: false, activeCacheTtlMs: 0, ...rest });
}

export const basicAuth = (id: string, secret: string) => "Basic " + Buffer.from(`${id}:${secret}`).toString("base64");
export const FORM = { "content-type": "application/x-www-form-urlencoded" };

export async function tokenFor(app: Awaited<ReturnType<typeof testServer>>, id: keyof typeof CLIENT_SECRETS, scope?: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/cctns/v1/oauth/token", headers: { ...FORM, authorization: basicAuth(id, CLIENT_SECRETS[id]) }, payload: `grant_type=client_credentials${scope ? `&scope=${scope}` : ""}` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().access_token;
}
