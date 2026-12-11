// The real CCTNS simulator for the moved connector integration tests (TS-FR009-INT-01 connector part, formerly
// apps/kavach-api/src/__tests__/events.connector.test.ts + helpers/events.ts). A cctns_sim database is built next to the
// case_fir database on the same throwaway server the FR-002 §3.5 way: apps/cctns-simulator/scripts/bootstrap-roles.sql
// as the superuser (replayed here without psql: its \set defaults, :'var' literals and \gexec are interpreted), migrate as
// cctns_sim_migrator, a small synthetic generator run loaded as the owner; the REST server runs in-process as
// cctns_sim_api with a per-run OAuth client secret. Passwords are generated per run and never written anywhere.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type net from "node:net";
import path from "node:path";
import pg from "pg";
import { testEnv } from "./helpers";

const SIM = path.resolve(__dirname, "../../../cctns-simulator");

function adminBase(): string {
  const u = new URL(testEnv().url);
  u.pathname = "";
  return u.toString().replace(/\/$/, "");
}

async function q<T = Record<string, unknown>>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end().catch(() => undefined);
  }
}

const quoteLiteral = (v: string) => `'${v.replace(/'/g, "''")}'`;

/** Runs a psql script that only uses \if/\set defaults, :'var' literals, ; statements and \gexec. */
async function runPsqlScript(client: pg.Client, script: string, vars: Record<string, string>): Promise<void> {
  const lines = script.split("\n");
  let buf: string[] = [];
  let skipping = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const t = line.trim();
    if (t.startsWith("\\if")) {
      skipping = true; // the only \if block sets a default the caller always provides (db)
      continue;
    }
    if (t.startsWith("\\endif")) {
      skipping = false;
      continue;
    }
    if (skipping || t.startsWith("\\")) continue;
    if (t.startsWith("--") && buf.length === 0) continue;
    const gexec = /\\gexec$/.test(t);
    buf.push(gexec ? line.replace(/\\gexec$/, "") : line);
    if (!gexec && !t.endsWith(";")) continue;
    const sql = buf.join("\n").replace(/:'([a-z_]+)'/g, (_m, name: string) => {
      if (!(name in vars)) throw new Error(`bootstrap variable ${name} not provided`);
      return quoteLiteral(vars[name]);
    });
    buf = [];
    if (gexec) {
      const r = await client.query({ text: sql, rowMode: "array" });
      for (const row of r.rows as unknown[][]) for (const cell of row) if (typeof cell === "string") await client.query(cell);
    } else {
      await client.query(sql);
    }
  }
}

export interface SimDb {
  db: string;
  admin: string;
  migrator: string;
  api: string;
}

const passwords = { migrator: randomBytes(18).toString("hex"), login: randomBytes(18).toString("hex") };

/** A fresh cctns_sim database (bootstrap + migrations + a small generated dataset). */
export async function freshSimDb(tag: string): Promise<SimDb> {
  if (!/^[a-z0-9_]{1,30}$/.test(tag)) throw new Error("bad tag");
  const base = adminBase();
  const db = `cs_cf_${tag}`;
  await q(`${base}/postgres`, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); // throwaway test server only
  await q(`${base}/postgres`, `CREATE DATABASE ${db}`);
  const host = new URL(base).host;
  const urls: SimDb = {
    db,
    admin: `${base}/${db}`,
    migrator: `postgres://cctns_sim_migrator:${passwords.migrator}@${host}/${db}`,
    api: `postgres://cctns_sim_api:${passwords.login}@${host}/${db}`,
  };
  const su = new pg.Client({ connectionString: urls.admin });
  su.on("notice", () => undefined);
  await su.connect();
  try {
    await runPsqlScript(su, readFileSync(path.join(SIM, "scripts/bootstrap-roles.sql"), "utf8"), {
      db,
      migrator_pw: passwords.migrator,
      app_pw: passwords.login,
      query_pw: passwords.login,
      eval_pw: passwords.login,
    });
  } finally {
    await su.end();
  }
  const { runMigrations } = await import("../../../cctns-simulator/scripts/migrate");
  await runMigrations(urls.migrator, () => undefined);
  const { generate } = await import("../../../cctns-simulator/src/generator");
  const { loadRun } = await import("../../../cctns-simulator/src/generator/load");
  const c = new pg.Client({ connectionString: urls.migrator });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    await loadRun(c, generate({ seed: 42, firs: 200, profile: "train" }));
  } finally {
    await c.end();
  }
  await q(`${base}/postgres`, `REVOKE TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
  return urls;
}

export interface SimHandle {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  close(): Promise<void>;
}

export async function startSim(apiUrl: string): Promise<SimHandle> {
  const { buildServer } = await import("../../../cctns-simulator/src/server");
  const { hashSecret } = await import("../../../cctns-simulator/src/oauth/client-store");
  const { parseFaultConfig } = await import("../../../cctns-simulator/src/faults");
  const clientSecret = randomBytes(24).toString("hex");
  const app = await buildServer({
    config: {
      databaseUrl: apiUrl,
      tokenSecret: randomBytes(32).toString("hex"),
      tokenTtlSeconds: 900,
      clients: [{ client_id: "case-fir-connector", client_secret_hash: await hashSecret(clientSecret), scopes: ["cctns.fir.read", "cctns.person.read", "cctns.changes.read"] }],
      faults: parseFaultConfig({}),
      port: 0,
      shutdownTimeoutMs: 1000,
    },
    logger: false,
    activeCacheTtlMs: 0,
    rateLimitMax: 1_000_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as net.AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/cctns/v1`, clientId: "case-fir-connector", clientSecret, close: () => app.close() };
}

export interface Station {
  ps_cd: string;
  dist_cd: string;
}

export async function pickStation(simApiUrl: string, offset = 0): Promise<Station> {
  const rows = await q<Station>(simApiUrl, "SELECT ps_cd, dist_cd FROM cctns.m_police_station ORDER BY ps_cd OFFSET $1 LIMIT 1", [offset]);
  if (!rows.length) throw new Error("no station");
  return rows[0];
}

async function crimeHead(c: pg.ClientBase): Promise<string> {
  const r = await c.query("SELECT crime_head_cd FROM cctns.m_crime_head WHERE parent_cd IS NOT NULL ORDER BY crime_head_cd LIMIT 1");
  return r.rows[0].crime_head_cd as string;
}

function istNowText(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

/** Inserts one FIR (one outbox row, one version) in its own transaction, or on the given open client. */
export async function simInsertFir(simApiUrl: string, o: { accused?: Array<{ gender: "M" | "F"; age: number }> } = {}, client?: pg.ClientBase): Promise<{ firId: number; version: number; psCd: string }> {
  const own = !client;
  const c = client ?? new pg.Client({ connectionString: simApiUrl });
  if (own) await (c as pg.Client).connect();
  try {
    if (own) await c.query("BEGIN");
    const st = await pickStation(simApiUrl);
    const firId = Number((await c.query("SELECT nextval('cctns.t_fir_registration_fir_id_seq') AS id")).rows[0].id);
    const regNum = `${st.ps_cd}/2026/C${String(firId % 1_000_000).padStart(6, "0")}`;
    await c.query(
      `INSERT INTO cctns.t_fir_registration (fir_id, fir_reg_num, ps_cd, fir_reg_dt, info_receipt_dt, occ_geo_prec_cd, brief_facts, fir_status_cd)
       VALUES ($1, $2, $3, $4::timestamp, $4::timestamp, 'S', 'synthetic test FIR', 'UI')`,
      [firId, regNum, st.ps_cd, istNowText()],
    );
    await c.query("SELECT set_config('cctns.bulk_load', 'on', true)");
    await c.query("INSERT INTO cctns.t_crime_details (fir_id, crime_head_cd, modus_operandi, weapon_used) VALUES ($1, $2, 'test', NULL)", [firId, await crimeHead(c)]);
    for (const a of o.accused ?? []) {
      const p = await c.query("INSERT INTO cctns.t_person (name_en, name_te, gender_cd, age_yrs, dist_cd) VALUES ('Test Accused', 'పరీక్ష', $1, $2, $3) RETURNING person_id", [a.gender, a.age, st.dist_cd]);
      await c.query("INSERT INTO cctns.t_fir_person (fir_id, person_id, role_cd) VALUES ($1, $2, 'ACC')", [firId, p.rows[0].person_id]);
    }
    await c.query("SELECT set_config('cctns.bulk_load', 'off', true)");
    const v = await c.query("SELECT record_version FROM cctns.t_fir_registration WHERE fir_id = $1", [firId]);
    if (own) await c.query("COMMIT");
    return { firId, version: Number(v.rows[0].record_version), psCd: st.ps_cd };
  } catch (e) {
    if (own) await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    if (own) await (c as pg.Client).end().catch(() => undefined);
  }
}

export async function simUpdateFir(simApiUrl: string, firId: number): Promise<number> {
  const r = await q<{ record_version: number }>(simApiUrl, "UPDATE cctns.t_fir_registration SET fir_status_cd = 'CS' WHERE fir_id = $1 RETURNING record_version", [firId]);
  return Number(r[0].record_version);
}

export async function simOpenTxn(simApiUrl: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: simApiUrl });
  await c.connect();
  await c.query("BEGIN");
  return c;
}

export async function maxChangeSeq(simApiUrl: string): Promise<bigint> {
  const r = await q<{ m: string }>(simApiUrl, "SELECT COALESCE(max(change_seq), 0)::text AS m FROM cctns_outbox.fir_change");
  return BigInt(r[0].m);
}

export type ProxyRule = (req: { method: string; path: string }) => { status: number; body: unknown; headers?: Record<string, string> } | null;

/** Test-only HTTP proxy in front of the simulator ("a test-only fake HTTP server on CCTNS_SIM_BASE_URL"). */
export async function startFaultProxy(targetBaseUrl: string): Promise<{ baseUrl: string; setRule(r: ProxyRule | null): void; hits: Array<{ path: string; status: number }>; close(): Promise<void> }> {
  const http = await import("node:http");
  const target = new URL(targetBaseUrl);
  let rule: ProxyRule | null = null;
  const hits: Array<{ path: string; status: number }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const p = (req.url ?? "/").replace(/^\/cctns\/v1/, "");
    const r = rule ? rule({ method: req.method ?? "GET", path: p }) : null;
    if (r) {
      hits.push({ path: p, status: r.status });
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.body));
      return;
    }
    const upstream = await fetch(`${target.origin}${req.url}`, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "content-length", "connection"].includes(k)).map(([k, v]) => [k, String(v)])),
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    hits.push({ path: p, status: upstream.status });
    const headers: Record<string, string> = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
    const ra = upstream.headers.get("retry-after");
    if (ra) headers["retry-after"] = ra;
    res.writeHead(upstream.status, headers);
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/cctns/v1`,
    setRule: (r) => {
      rule = r;
    },
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export { q as simQuery };
