/**
 * Demo-bundle database bootstrap (LLD FR-007 §5; D-7.4 "credentials have one source", D-7.5 owner vs runtime logins).
 *
 *   node apps/kavach-api/dist/scripts/bundle-init.js --phase databases|logins|alt [--run-dir /run/kavach-demo]
 *
 * Connects as the superuser `postgres` (POSTGRES_PASSWORD) to the host/port of KAVACH_MIGRATOR_DATABASE_URL. Every login
 * name, password and database is PARSED from the contract URLs (new URL(u): decodeURIComponent(username/password),
 * database = pathname.slice(1)), so a value is never typed twice. Roles are created with format('%I', '%L') on the
 * server (quote_ident / quote_literal); an existing login gets ALTER ROLE … PASSWORD (rotation, TC-007-08). Idempotent.
 *
 *   databases  cctns_sim (owner = CCTNS_SIM_MIGRATOR login, ltree), kavach (owner = KAVACH_MIGRATOR login, ltree postgis
 *              vector — stock PostgreSQL / Cloud SQL extensions only, AM-CLOUDSQL-NOTSDB; schemas kavach + analytics),
 *              policing_platform (owner = platform DATABASE_URL login,
 *              vector). Migrator logins are NOSUPERUSER NOCREATEDB NOCREATEROLE; the NOLOGIN group roles the
 *              migrations expect are pre-created and granted to the migrator WITH ADMIN OPTION (AM-P02-A).
 *   logins     after the simulator + kavach migrations: runtime logins from CCTNS_SIM_DATABASE_URL (cctns_writer),
 *              CCTNS_QUERY_DATABASE_URL (kavach_query + kavach_scope_binder), CCTNS_TRUTH_DATABASE_URL (kavach_eval),
 *              KAVACH_DATABASE_URL (kavach_api_runtime), KAVACH_WORKER_DATABASE_URL (kavach_worker_runtime),
 *              ANALYTICS_DATABASE_URL (kavach_analytics_runtime), MARTIN_DATABASE_URL (martin_rt: SELECT on
 *              analytics.area_boundary only); CONNECT on their databases; then scripts/bootstrap-roles.sql as the kavach
 *              migrator (group grants; data-model/schema-roles.sql sections "gate runtime" + "kavach runtime").
 *   alt        database cctns_alt (owner = simulator migrator, ltree), schema-cctns-sim.sql + fixture_cctns_alt.sql as
 *              the migrator, CONNECT for the query login, and <run-dir>/alt.env with CCTNS_QUERY_DATABASE_URL = the main
 *              query URL with database cctns_alt (D-7.3: same login, configuration only).
 * Nothing is printed but names; passwords never reach stdout/stderr.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { Client, type ClientConfig } from "pg";

export interface Login { user: string; password: string; database: string; host: string; port: number }

/** LLD FR-007 §5: parse login, password and database from a connection URL. */
export function loginOf(url: string, name = "url"): Login {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${name}: not a URL`);
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error(`${name}: not a postgres URL`);
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const database = decodeURIComponent(u.pathname.slice(1));
  if (!user || !password || !database) throw new Error(`${name}: needs user, password and database`);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(user)) throw new Error(`${name}: login name must match [a-z_][a-z0-9_]*`);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(database)) throw new Error(`${name}: database name must match [a-z_][a-z0-9_]*`);
  return { user, password, database, host: u.hostname, port: Number(u.port || 5432) };
}

/** URL with the database (path) replaced — D-7.3 / §5.3 step 4. Query string (TLS options) kept. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

export interface BundleUrls {
  simMigrator: string; kavachMigrator: string; platform: string;
  simApi?: string; query?: string; truth?: string; kavachApi?: string; kavachWorker?: string; analytics?: string; martin?: string;
}

export function urlsFromEnv(env: NodeJS.ProcessEnv = process.env): BundleUrls {
  const need = (n: string) => {
    const v = env[n];
    if (!v) throw new Error(`FATAL: ${n} is required`);
    return v;
  };
  return {
    simMigrator: need("CCTNS_SIM_MIGRATOR_DATABASE_URL"),
    kavachMigrator: need("KAVACH_MIGRATOR_DATABASE_URL"),
    platform: need("DATABASE_URL"),
    simApi: env.CCTNS_SIM_DATABASE_URL,
    query: env.CCTNS_QUERY_DATABASE_URL,
    truth: env.CCTNS_TRUTH_DATABASE_URL,
    kavachApi: env.KAVACH_DATABASE_URL,
    kavachWorker: env.KAVACH_WORKER_DATABASE_URL,
    analytics: env.ANALYTICS_DATABASE_URL,
    martin: env.MARTIN_DATABASE_URL,
  };
}

/** Opens a superuser connection to a database of the bundle server. */
export type SuperuserConnect = (database: string) => Promise<Client>;

export function superuserFromEnv(env: NodeJS.ProcessEnv = process.env): SuperuserConnect {
  const pw = env.POSTGRES_PASSWORD;
  if (!pw) throw new Error("FATAL: POSTGRES_PASSWORD is required");
  const m = loginOf(env.KAVACH_MIGRATOR_DATABASE_URL ?? "", "KAVACH_MIGRATOR_DATABASE_URL");
  const ssl = tlsConfig(env);
  return async (database) => {
    const c = new Client({ host: m.host, port: m.port, user: "postgres", password: pw, database, ssl } as ClientConfig);
    await c.connect();
    return c;
  };
}

/** Same TLS rule as packages/api-core db.ts: DATABASE_SSL=false → plain; else verify against DATABASE_SSL_CA_PATH. */
function tlsConfig(env: NodeJS.ProcessEnv): ClientConfig["ssl"] {
  if (env.DATABASE_SSL === "false") return undefined;
  const ca = env.DATABASE_SSL_CA_PATH ? readFileSync(env.DATABASE_SSL_CA_PATH, "utf8") : undefined;
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

export function connectAs(url: string, env: NodeJS.ProcessEnv = process.env): Client {
  const l = loginOf(url);
  return new Client({ host: l.host, port: l.port, user: l.user, password: l.password, database: l.database, ssl: tlsConfig(env) } as ClientConfig);
}

async function withClient<T>(connect: Promise<Client>, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await connect;
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** CREATE ROLE … LOGIN if absent, else ALTER ROLE … PASSWORD (idempotent; password rotation). */
export async function ensureLogin(c: Client, l: Pick<Login, "user" | "password">, inRoles: string[] = []): Promise<void> {
  await c.query(
    `DO $do$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${l.user}') THEN
         EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT', '${l.user}', ${pgLiteral(l.password)});
       ELSE
         EXECUTE format('ALTER ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT', '${l.user}', ${pgLiteral(l.password)});
       END IF;
     END $do$`,
  );
  for (const g of inRoles) {
    await ensureGroup(c, g);
    await c.query(`GRANT ${ident(g)} TO ${ident(l.user)}`);
  }
}

export async function ensureGroup(c: Client, g: string): Promise<void> {
  await c.query(`DO $do$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${g}') THEN CREATE ROLE ${ident(g)} NOLOGIN; END IF; END $do$`);
}

function ident(s: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) throw new Error(`bad identifier`);
  return `"${s}"`;
}

/** Dollar-quoted literal with a random tag, so the value can never close the quote. */
function pgLiteral(v: string): string {
  let tag = "p";
  while (v.includes(`$${tag}$`)) tag += "x";
  return `$${tag}$${v}$${tag}$`;
}

async function ensureDatabase(su: SuperuserConnect, db: string, owner: string): Promise<void> {
  await withClient(su("postgres"), async (c) => {
    const r = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);
    if (r.rowCount === 0) await c.query(`CREATE DATABASE ${ident(db)} OWNER ${ident(owner)}`);
    else await c.query(`ALTER DATABASE ${ident(db)} OWNER TO ${ident(owner)}`);
  });
}

/** kavach DB extensions (schema-kavach.sql): all on Cloud SQL for PostgreSQL 15's supported list (AM-CLOUDSQL-NOTSDB). */
export const KAVACH_EXTENSIONS: readonly string[] = ["ltree", "postgis", "vector"];

const SIM_GROUPS = ["cctns_writer", "kavach_query", "kavach_scope_binder", "kavach_eval"];
const KAVACH_GROUPS = ["ai_signoff_runtime", "ai_signoff_signer", "kavach_api_runtime", "kavach_worker_runtime", "kavach_analytics_runtime", "martin_rt"];

export function assertConsistentLogins(urls: BundleUrls): void {
  // a login is cluster-wide: the same name in two URLs must carry the same password (e.g. kavach_api in
  // KAVACH_DATABASE_URL and CCTNS_QUERY_DATABASE_URL)
  const seen = new Map<string, { pw: string; name: string }>();
  for (const [name, url] of Object.entries(urls)) {
    if (!url) continue;
    const l = loginOf(url, name);
    const prev = seen.get(l.user);
    if (prev && prev.pw !== l.password) throw new Error(`login ${l.user}: ${prev.name} and ${name} carry different passwords`);
    seen.set(l.user, { pw: l.password, name });
  }
}

/** §5.1 --phase databases */
export async function phaseDatabases(su: SuperuserConnect, urls: BundleUrls, log: (s: string) => void = console.log): Promise<void> {
  assertConsistentLogins(urls);
  const sim = loginOf(urls.simMigrator, "CCTNS_SIM_MIGRATOR_DATABASE_URL");
  const kav = loginOf(urls.kavachMigrator, "KAVACH_MIGRATOR_DATABASE_URL");
  const plat = loginOf(urls.platform, "DATABASE_URL");
  await withClient(su("postgres"), async (c) => {
    for (const l of [sim, kav, plat]) await ensureLogin(c, l);
    for (const g of [...SIM_GROUPS, ...KAVACH_GROUPS]) await ensureGroup(c, g);
    for (const g of SIM_GROUPS) await c.query(`GRANT ${ident(g)} TO ${ident(sim.user)} WITH ADMIN OPTION`);
    for (const g of KAVACH_GROUPS) await c.query(`GRANT ${ident(g)} TO ${ident(kav.user)} WITH ADMIN OPTION`);
  });
  await ensureDatabase(su, sim.database, sim.user);
  await ensureDatabase(su, kav.database, kav.user);
  await ensureDatabase(su, plat.database, plat.user);
  await withClient(su(sim.database), async (c) => {
    await c.query("CREATE EXTENSION IF NOT EXISTS ltree");
    await c.query(`ALTER SCHEMA public OWNER TO ${ident(sim.user)}`);
    await simCatalogHatches(c, sim.user);
  });
  await withClient(su(kav.database), async (c) => {
    for (const e of KAVACH_EXTENSIONS) await c.query(`CREATE EXTENSION IF NOT EXISTS ${e}`);
    for (const s of ["kavach", "analytics"]) await c.query(`CREATE SCHEMA IF NOT EXISTS ${s} AUTHORIZATION ${ident(kav.user)}`);
    for (const s of ["public", "kavach", "analytics"]) await c.query(`ALTER SCHEMA ${s} OWNER TO ${ident(kav.user)}`);
    // AM-CLOUDSQL-NOTSDB: the kavach DB must stay deployable on Cloud SQL for PostgreSQL 15 — no other extension
    const extra = await c.query("SELECT extname FROM pg_extension WHERE NOT (extname = ANY($1::text[])) ORDER BY 1", [["plpgsql", ...KAVACH_EXTENSIONS]]);
    if (extra.rowCount) throw new Error(`kavach database carries extension(s) outside ${KAVACH_EXTENSIONS.join("/")}: ${extra.rows.map((r) => r.extname).join(", ")} (AM-CLOUDSQL-NOTSDB)`);
  });
  await withClient(su(plat.database), async (c) => {
    await c.query("CREATE EXTENSION IF NOT EXISTS vector");
    await c.query(`ALTER SCHEMA public OWNER TO ${ident(plat.user)}`);
  });
  log(`[bundle-init] databases: ${sim.database} (owner ${sim.user}), ${kav.database} (owner ${kav.user}), ${plat.database} (owner ${plat.user})`);
}

/** schema-cctns-sim.sql "close the setting/role escape hatches" need the pg_catalog owner (superuser). */
async function simCatalogHatches(c: Client, migrator: string): Promise<void> {
  await c.query("REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC");
  await c.query(`GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO cctns_writer, ${ident(migrator)}`);
  await c.query("REVOKE UPDATE ON pg_catalog.pg_settings FROM PUBLIC");
}

/** §5.2 --phase logins */
export async function phaseLogins(su: SuperuserConnect, urls: BundleUrls, bootstrapSql: string, log: (s: string) => void = console.log,
  migratorConnect: (url: string) => Client = (u) => connectAs(u)): Promise<void> {
  assertConsistentLogins(urls);
  const sim = loginOf(urls.simMigrator, "CCTNS_SIM_MIGRATOR_DATABASE_URL");
  const kav = loginOf(urls.kavachMigrator, "KAVACH_MIGRATOR_DATABASE_URL");
  const plan: Array<{ name: string; url?: string; groups: string[]; db: string }> = [
    { name: "CCTNS_SIM_DATABASE_URL", url: urls.simApi, groups: ["cctns_writer"], db: sim.database },
    { name: "CCTNS_QUERY_DATABASE_URL", url: urls.query, groups: ["kavach_query", "kavach_scope_binder"], db: sim.database },
    { name: "CCTNS_TRUTH_DATABASE_URL", url: urls.truth, groups: ["kavach_eval"], db: sim.database },
    { name: "KAVACH_DATABASE_URL", url: urls.kavachApi, groups: ["kavach_api_runtime"], db: kav.database },
    { name: "KAVACH_WORKER_DATABASE_URL", url: urls.kavachWorker, groups: ["kavach_worker_runtime"], db: kav.database },
    { name: "ANALYTICS_DATABASE_URL", url: urls.analytics, groups: ["kavach_analytics_runtime"], db: kav.database },
    { name: "MARTIN_DATABASE_URL", url: urls.martin, groups: ["martin_rt"], db: kav.database },
  ];
  await withClient(su("postgres"), async (c) => {
    for (const p of plan) {
      if (!p.url) throw new Error(`FATAL: ${p.name} is required for --phase logins`);
      const l = loginOf(p.url, p.name);
      if (l.database !== p.db) throw new Error(`${p.name}: database must be ${p.db}`);
      if (l.user === sim.user || l.user === kav.user) throw new Error(`${p.name}: runtime login must not be a migrator`);
      await ensureLogin(c, l, p.groups);
      await c.query(`GRANT CONNECT ON DATABASE ${ident(p.db)} TO ${ident(l.user)}`);
    }
  });
  // group grants in the kavach database, as the owner (scripts/bootstrap-roles.sql)
  const m = migratorConnect(urls.kavachMigrator);
  await m.connect();
  try {
    await m.query(bootstrapSql);
  } finally {
    await m.end();
  }
  log(`[bundle-init] logins: ${plan.map((p) => `${loginOf(p.url!).user}→${p.groups.join("+")}`).join(", ")}`);
}

/** §5.3 --phase alt: returns the kavach-api-alt CCTNS_QUERY_DATABASE_URL. */
export async function phaseAlt(su: SuperuserConnect, urls: BundleUrls, sql: { schema: string; fixture: string }, altDb = "cctns_alt",
  log: (s: string) => void = console.log, migratorConnect: (url: string) => Client = (u) => connectAs(u)): Promise<string> {
  if (!urls.query) throw new Error("FATAL: CCTNS_QUERY_DATABASE_URL is required for --phase alt");
  const sim = loginOf(urls.simMigrator, "CCTNS_SIM_MIGRATOR_DATABASE_URL");
  const q = loginOf(urls.query, "CCTNS_QUERY_DATABASE_URL");
  await ensureDatabase(su, altDb, sim.user);
  await withClient(su(altDb), async (c) => {
    await c.query("CREATE EXTENSION IF NOT EXISTS ltree");
    await c.query(`ALTER SCHEMA public OWNER TO ${ident(sim.user)}`);
    await simCatalogHatches(c, sim.user);
  });
  const m = migratorConnect(withDatabase(urls.simMigrator, altDb));
  await m.connect();
  try {
    const applied = await m.query("SELECT to_regnamespace('fixture_cctns_alt') IS NOT NULL AS present");
    if (!applied.rows[0].present) {
      await m.query(sql.schema);
      await m.query(sql.fixture);
    }
  } finally {
    await m.end();
  }
  await withClient(su("postgres"), (c) => c.query(`GRANT CONNECT ON DATABASE ${ident(altDb)} TO ${ident(q.user)}`));
  log(`[bundle-init] alt: ${altDb} (owner ${sim.user}); query login ${q.user} granted CONNECT`);
  return withDatabase(urls.query, altDb);
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const APP_ROOT = path.resolve(__dirname, "..", existsSync(path.resolve(__dirname, "..", "package.json")) ? "" : "..");

export async function main(argv = process.argv.slice(2), env = process.env): Promise<number> {
  const phase = arg(argv, "--phase");
  if (!phase || !["databases", "logins", "alt"].includes(phase)) {
    console.error("usage: bundle-init --phase databases|logins|alt [--run-dir /run/kavach-demo] [--data-model <dir>] [--fixtures <dir>]");
    return 2;
  }
  const urls = urlsFromEnv(env);
  const su = superuserFromEnv(env);
  if (phase === "databases") await phaseDatabases(su, urls);
  else if (phase === "logins") await phaseLogins(su, urls, readFileSync(path.join(APP_ROOT, "scripts", "bootstrap-roles.sql"), "utf8"));
  else {
    const dataModel = arg(argv, "--data-model") ?? "/data-model";
    const fixtures = arg(argv, "--fixtures") ?? "/fixtures";
    const runDir = arg(argv, "--run-dir") ?? "/run/kavach-demo";
    const altUrl = await phaseAlt(su, urls, {
      schema: readFileSync(path.join(dataModel, "schema-cctns-sim.sql"), "utf8"),
      fixture: readFileSync(path.join(fixtures, "fixture_cctns_alt.sql"), "utf8"),
    });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, "alt.env"), `CCTNS_QUERY_DATABASE_URL=${altUrl}\n`, { mode: 0o600 });
    console.log(`[bundle-init] wrote ${path.join(runDir, "alt.env")} (CCTNS_QUERY_DATABASE_URL, database cctns_alt)`);
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`[bundle-init] FAILED ${(e as Error).message}`);
    process.exit(1);
  });
}
