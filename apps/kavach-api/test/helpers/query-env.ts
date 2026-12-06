// FR-004 test environment (lld/FR-004-tests.md "Environment"; TS-FR004-UNIT-02 / INT-01 / SCOPE-01). Throwaway only:
//  - kavach DB: the run's fresh test container (src/test-global-setup.ts) as the runtime login kavach_api; prompts are
//    synced from apps/kavach-api/prompts by the migration owner (sync-prompts.ts), once per run.
//  - cctns_sim: a copy of the D-SIM-1K template (generate --seed 42 --firs 1000 --profile train) in the same container,
//    queried as the REAL non-superuser login kavach_api (member of kavach_query + kavach_scope_binder, FR-002 §3.5);
//    owner checks use the migration owner cctns_sim_migrator (CCTNS_SIM_MIGRATOR_DATABASE_URL equivalent).
//  - Gateway: the shared api-core gateway (createLlmProvider: masking, prompt versions, prediction log) with a scripted
//    fetch — NO network call, no real key. Every outbound provider payload is recorded for the PII assertions.
// No password, token or secret is written to disk or logged.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import pg, { Pool } from "pg";
import { createLlmProvider, type LlmProvider, type QueryFn } from "@puda/api-core";
import { mintDelegationToken, type PostingClaim } from "@policing-platform/authz";
import { launchClaims, signLaunch } from "../../../../packages/authz/src/__tests__/helpers";
import { buildKavachApp } from "../../src/app";
import type { KavachConfig } from "../../src/config";
import { createKavachSession } from "../../src/auth/session";
import { syncPrompts } from "../../scripts/sync-prompts";
import { freshSimDb, q } from "../../src/__tests__/helpers/events";
import { platformKeys, sessionCookie, testConfig, testDb, type Platform } from "../../src/__tests__/helpers";
import { CONTAINER, REPO, poolFor, provisionEmptyKavachDb, type KavachTestDb } from "../../src/__tests__/db-env";
import { runKavachMigrations } from "../../src/migrate-runner";
import { createMemoryObjectStore, type ObjectStore } from "../../src/storage/object-store";
import { initSqlParser } from "../../src/query/sql-validator";

export { q };

// ───────────── personas (FR-004-tests / FR-008-tests §Setup) ─────────────
export const PATH = {
  AP: "ap",
  GNT: "ap.rng_guntur.dst_2814",
  GNT1: "ap.rng_guntur.dst_2814.sdv_281401",
  GNT1A: "ap.rng_guntur.dst_2814.sdv_281401.cir_28140101",
  KRS: "ap.rng_eluru.dst_2812",
  /** a Guntur station with FIRs in D-SIM-1K (stands in for "PS1") */
  PS1: "ap.rng_guntur.dst_2814.sdv_281402.cir_28140204.ps_28140014",
} as const;

export interface Persona { u: string; roles: string[]; paths: string[] }
export const PERSONA = {
  "P-AN-GNT": { u: "an_gnt", roles: ["analyst"], paths: [PATH.GNT] },
  "P-AN-KRS": { u: "an_krs", roles: ["analyst"], paths: [PATH.KRS] },
  "P-SP-GNT": { u: "sp_gnt", roles: ["ap_officer", "sp"], paths: [PATH.GNT] },
  "P-SP-KRS": { u: "sp_krs", roles: ["ap_officer", "sp"], paths: [PATH.KRS] },
  "P-DGP": { u: "dgp_ap", roles: ["ap_officer", "dgp"], paths: [PATH.AP] },
  "P-CI-GNT1A": { u: "ci_gnt1a", roles: ["ap_officer", "ci"], paths: [PATH.GNT1A] },
  "P-SHO-PS1": { u: "sho_ps1", roles: ["ap_officer", "sho"], paths: [PATH.PS1] },
  "P-NOPOST": { u: "sp_nopost", roles: ["ap_officer", "sp"], paths: [] },
  "P-ADMIN": { u: "admin_plat", roles: ["platform_administrator"], paths: [] },
} satisfies Record<string, Persona>;

// ───────────── databases ─────────────
export interface QueryDb { db: string; admin: string; owner: string; query: string }

/** A fresh copy of the D-SIM-1K cctns_sim template; `query` = kavach_api (CCTNS_QUERY_DATABASE_URL). */
export async function cctnsQueryDb(tag: string): Promise<QueryDb> {
  const u = await freshSimDb(tag);
  const k = testDb();
  const host = `127.0.0.1:${new URL(k.adminBase).port}/${u.db}`;
  return { db: u.db, admin: u.admin, owner: u.migrator, query: `postgres://kavach_api:${k.passwords.login}@${host}` };
}

/**
 * A cctns_sim with `firs` synthetic FIRs (generator --seed 42 --profile train), built the FR-002 §3.5 way in the
 * throwaway container: bootstrap-roles.sql as superuser, migrate as cctns_sim_migrator, load as the owner. Used by the
 * NFR-1 perf suite (100k FIRs, nfr-thresholds NFR-1 data).
 */
export async function cctnsSizedDb(tag: string, firs: number): Promise<QueryDb> {
  if (!/^[a-z0-9_]{1,30}$/.test(tag) || !Number.isInteger(firs) || firs < 1) throw new Error("bad sized-db args");
  const k = testDb();
  const db = `cs_${tag}`;
  const host = `127.0.0.1:${new URL(k.adminBase).port}/${db}`;
  await q(`${k.adminBase}/postgres`, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); // throwaway test container only
  await q(`${k.adminBase}/postgres`, `CREATE DATABASE ${db}`);
  const script =
    `\\set db ${db}\n\\set migrator_pw '${k.passwords.migrator}'\n\\set app_pw '${k.passwords.login}'\n` +
    `\\set query_pw '${k.passwords.login}'\n\\set eval_pw '${k.passwords.login}'\n` +
    readFileSync(path.join(REPO, "apps/cctns-simulator/scripts/bootstrap-roles.sql"), "utf8");
  execFileSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-X"], { input: script, stdio: ["pipe", "ignore", "pipe"] });
  const owner = `postgres://cctns_sim_migrator:${k.passwords.migrator}@${host}`;
  const { runMigrations } = await import("../../../cctns-simulator/scripts/migrate");
  await runMigrations(owner, () => undefined);
  const { generate } = await import("../../../cctns-simulator/src/generator");
  const { loadRun } = await import("../../../cctns-simulator/src/generator/load");
  const c = new pg.Client({ connectionString: owner });
  c.on("notice", () => undefined);
  await c.connect();
  try {
    await loadRun(c, generate({ seed: 42, firs, profile: "train" }));
    await c.query("ANALYZE");
  } finally {
    await c.end();
  }
  return { db, admin: `${k.adminBase}/${db}`, owner, query: `postgres://kavach_api:${k.passwords.login}@${host}` };
}

let promptsSynced = false;
/** sync-prompts as the kavach migration owner (once per run). */
export async function ensurePromptsSynced(): Promise<void> {
  if (promptsSynced) return;
  const pool = new Pool({ connectionString: testDb().migratorUrl, max: 2 });
  try {
    await syncPrompts(pool, { log: () => undefined });
  } finally {
    await pool.end();
  }
  promptsSynced = true;
}

// ───────────── scripted gateway ─────────────
export type UseCaseName = "NL_TO_SQL" | "ANSWER_RATIONALE" | "HYBRID_ROUTER" | "DOCS_ANSWER" | "VISION_ANALYSIS" | "EMBEDDING" | "UNKNOWN";
/** images: data URLs of image parts (vision); url: provider endpoint called */
export interface GatewayCall { useCase: UseCaseName; system: string; user: string; raw: string; at: number; n: number; images?: string[]; url?: string; texts?: string[] }
export type Reply = { json: unknown } | { status: number } | { raw: string };
export type Script = (call: GatewayCall, calls: GatewayCall[]) => Reply | Promise<Reply>;

/** EMBEDDING stub: vectors for the (masked) texts, or an HTTP status to simulate an outage */
export type Embedder = (texts: string[]) => number[][] | { status: number };
export interface StubGateway { llm: LlmProvider; calls: GatewayCall[]; setScript(s: Script): void; setEmbedder(e: Embedder): void; host: string }

/** FR-005-tests "Environment": deterministic 1536-d unit vectors seeded by sha256(text) — identical text → identical vector. */
export function seededVector(text: string, dims = 1536): number[] {
  const out: number[] = [];
  let seed = createHash("sha256").update(text).digest();
  while (out.length < dims) {
    for (let i = 0; i + 4 <= seed.length && out.length < dims; i += 4) out.push(seed.readInt32LE(i) / 2 ** 31);
    seed = createHash("sha256").update(seed).digest();
  }
  const norm = Math.sqrt(out.reduce((a, x) => a + x * x, 0)) || 1;
  return out.map((x) => x / norm);
}
export const seededEmbedder: Embedder = (texts) => texts.map((t) => seededVector(t));

let hostSeq = 0;

function useCaseOf(system: string): UseCaseName {
  if (system.startsWith("You translate a police officer's question")) return "NL_TO_SQL";
  if (system.startsWith("You explain the result of a database query")) return "ANSWER_RATIONALE";
  if (system.startsWith("Decide where the answer to a police officer's question")) return "HYBRID_ROUTER";
  if (system.startsWith("Answer a police officer's question using only")) return "DOCS_ANSWER";
  if (system.startsWith("You analyse one image")) return "VISION_ANALYSIS";
  return "UNKNOWN";
}

type ContentPart = { type: string; text?: string; image_url?: { url: string } };
const textOfContent = (c: string | ContentPart[]) => (typeof c === "string" ? c : c.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n\n"));
const imagesOfContent = (c: string | ContentPart[]) => (typeof c === "string" ? [] : c.filter((p) => p.type === "image_url").map((p) => p.image_url?.url ?? ""));

/** Shared gateway with a scripted provider (openai wire format); prompts / prediction log hit the real kavach DB. */
export function stubGateway(kavachQueryFn: QueryFn, script: Script): StubGateway {
  const host = `stub-${process.pid}-${++hostSeq}.gateway.test`;
  const calls: GatewayCall[] = [];
  let current = script;
  let embedder: Embedder = seededEmbedder;
  const queryFn: QueryFn = async (text, params) => {
    if (text.includes("FROM llm_provider_config")) {
      return {
        rows: [{
          config_id: "stub", provider: "openai", display_name: "stub", api_base_url: `https://${host}/v1`, api_key_enc: "test-key-not-a-secret",
          model_id: "stub-model", is_active: true, is_default: true, max_tokens: 2048, temperature: 0.3, timeout_ms: 30_000, max_retries: 0, config_jsonb: {},
        }],
        rowCount: 1,
      } as never;
    }
    return kavachQueryFn(text, params);
  };
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    const u = String(url);
    if (u.endsWith("/embeddings")) {
      const eb = JSON.parse(raw) as { model: string; input: string[] };
      calls.push({ useCase: "EMBEDDING", system: "", user: eb.input.join("\n"), raw, at: Date.now(), n: calls.length + 1, url: u, texts: eb.input });
      const v = embedder(eb.input);
      if (!Array.isArray(v)) return new Response("{}", { status: v.status, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ data: v.map((embedding) => ({ embedding })) }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string | ContentPart[] }> };
    const system = textOfContent(body.messages.find((m) => m.role === "system")?.content ?? "");
    const user = body.messages.filter((m) => m.role === "user").map((m) => textOfContent(m.content)).join("\n\n");
    const images = body.messages.filter((m) => m.role === "user").flatMap((m) => imagesOfContent(m.content));
    const call: GatewayCall = { useCase: useCaseOf(system), system, user, raw, at: Date.now(), n: calls.length + 1, url: u, ...(images.length ? { images } : {}) };
    calls.push(call);
    const r = await current(call, calls);
    if ("status" in r) return new Response("{}", { status: r.status, headers: { "Content-Type": "application/json" } });
    const content = "raw" in r ? r.raw : JSON.stringify(r.json);
    return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const llm = createLlmProvider({ queryFn, fetchFn, sleep: async () => undefined, env: {} });
  return { llm, calls, host, setScript: (s) => { current = s; }, setEmbedder: (e) => { embedder = e; } };
}

/** Typical script: NL_TO_SQL → the given SQL(s) in order; ANSWER_RATIONALE → an echo of TOTAL ROWS. */
export function sqlScript(sqls: string[] | ((call: GatewayCall, nth: number) => string), rationale?: (call: GatewayCall) => Reply): Script {
  let nth = 0;
  return (call) => {
    if (call.useCase === "NL_TO_SQL") {
      const sql = typeof sqls === "function" ? sqls(call, nth) : sqls[Math.min(nth, sqls.length - 1)];
      nth += 1;
      return { json: { sql, tables: [], assumptions: [] } };
    }
    if (call.useCase === "ANSWER_RATIONALE") {
      if (rationale) return rationale(call);
      const total = /TOTAL ROWS: (\d+)/.exec(call.user)?.[1] ?? "0";
      return { json: { answer: `There are ${total} matching records.`, rationale: `The query counted rows; total ${total}.`, language: "en" } };
    }
    return { status: 500 };
  };
}

// ───────────── app + sessions ─────────────
export interface QueryApp { app: FastifyInstance; gw: StubGateway; platform: Platform; kavach: Pool; db: QueryDb; store: ObjectStore; close(): Promise<void> }

/**
 * A scratch kavach database in the run's throwaway container (FR-005/006 suites write documents and images there, so the
 * shared run database keeps an empty corpus for the FR-004 suites): migrated as kavach_migrator, prompts synced.
 */
export async function scratchKavachDb(tag: string): Promise<KavachTestDb> {
  const k = testDb();
  const name = `kv_${tag}_${randomBytes(3).toString("hex")}`;
  const scratch = await provisionEmptyKavachDb(k.adminBase, name, k.passwords);
  const mig = poolFor(scratch.migratorUrl, 2);
  try {
    await runKavachMigrations(mig, () => undefined);
    await syncPrompts(mig, { log: () => undefined });
  } finally {
    await mig.end();
  }
  return scratch;
}

export async function startQueryApp(
  db: QueryDb,
  opts: { config?: Partial<KavachConfig>; script?: Script; kavachDb?: KavachTestDb; objectStore?: ObjectStore } = {},
): Promise<QueryApp> {
  await initSqlParser();
  if (!opts.kavachDb) await ensurePromptsSynced();
  const platform = await platformKeys();
  const kavach = new Pool({ connectionString: opts.kavachDb?.apiUrl ?? testDb().apiUrl, max: 4 });
  const gw = stubGateway((t, p) => kavach.query(t, p), opts.script ?? sqlScript(["SELECT 1 AS one"]));
  const store = opts.objectStore ?? createMemoryObjectStore();
  const app = await buildKavachApp(testConfig({ queryDatabaseUrl: db.query, ...opts.config }), {
    logger: false, rateLimitNamespace: randomBytes(8).toString("hex"),
    jwks: platform.jwks,
    llmProvider: gw.llm,
    kavachPool: kavach,
    objectStore: store,
    session: createKavachSession({ secret: randomBytes(32), secureCookies: false }),
  });
  await app.ready();
  return {
    app, gw, platform, kavach, db, store,
    close: async () => {
      await app.close();
      await kavach.end();
    },
  };
}

/**
 * A kavach session for a persona, issued by the app's own session signer with the claims the SSO exchange would carry
 * (roles, scopePaths = postings' paths). Used where a test needs many users: the SSO route is itself rate-limited
 * (30/min); the exchange path is covered by ssoLogin and P09's suites.
 */
export async function login(qa: QueryApp, p: Persona, suffix = randomBytes(3).toString("hex")): Promise<{ cookie: string; userId: string }> {
  const u = `${p.u}_${suffix}`;
  const postings: PostingClaim[] = p.paths.map((path) => ({ path, rank: "SP", rank_level: 4, designation: `Officer ${path}` }));
  const token = await qa.app.kavach.session.generateToken({ user_id: u, user_type: "OFFICER", roles: p.roles, scopePaths: p.paths, postings, tenant: "ap-police" });
  return { cookie: `kavach_session=${token}`, userId: u };
}

/** Real platform-SSO exchange (launch + aud=kavach delegation token) → `kavach_session=…` cookie. */
export async function ssoLogin(qa: QueryApp, p: Persona, suffix = randomBytes(3).toString("hex")): Promise<{ cookie: string; userId: string }> {
  const u = `${p.u}_${suffix}`;
  const postings: PostingClaim[] = p.paths.map((path) => ({ path, rank: "SP", rank_level: 4, designation: `Officer ${path}` }));
  const isAdmin = p.roles.includes("platform_administrator");
  const claims = launchClaims({ a: "kavach", u, d: `User ${u}`, p: isAdmin ? "platform_admin" : "ap_officer", t: "ap-police", j: p.paths, postings, n: randomUUID() });
  const token = await signLaunch(claims, { key: qa.platform.pair.privateKey, kid: qa.platform.pair.kid });
  const dlg = await mintDelegationToken({ username: u, postings, roles: p.roles }, "kavach", qa.platform.pair.privateKey, qa.platform.pair.kid, new Date());
  const res = await qa.app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", payload: { token, delegationToken: dlg.token } });
  if (res.statusCode !== 200) throw new Error(`SSO ${res.statusCode}: ${res.body}`);
  return { cookie: sessionCookie(res), userId: u };
}

/** A session issued directly by the app's session signer (e.g. an officer whose posting ended: scopePaths []). */
export async function mintedSession(qa: QueryApp, u: string, roles: string[], scopePaths: string[]): Promise<{ cookie: string; userId: string }> {
  const token = await qa.app.kavach.session.generateToken({ user_id: u, user_type: "OFFICER", roles, scopePaths, tenant: "ap-police" });
  return { cookie: `kavach_session=${token}`, userId: u };
}

export async function ask(qa: QueryApp, cookie: string, body: Record<string, unknown>) {
  const res = await qa.app.inject({ method: "POST", url: "/api/v1/query", headers: { cookie }, payload: body });
  return { status: res.statusCode, body: res.json() as Record<string, any>, headers: res.headers };
}

/** cctns write counters + FIR count as the owner (AT-FR004-10/12: 0 writes). */
export async function cctnsCounters(db: QueryDb): Promise<{ writes: number; firs: number }> {
  const w = await q<{ n: string }>(db.owner, "SELECT COALESCE(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::text AS n FROM pg_stat_user_tables WHERE schemaname = 'cctns'");
  const f = await q<{ n: string }>(db.owner, "SELECT count(*)::text AS n FROM cctns.t_fir_registration");
  return { writes: Number(w[0].n), firs: Number(f[0].n) };
}

/** FIR ids in the owner's view that lie at or below one of the paths (ground truth, independent of RLS). */
export async function firIdsInScope(db: QueryDb, paths: string[]): Promise<Set<string>> {
  const r = await q<{ id: string }>(
    db.owner,
    `SELECT f.fir_id::text AS id FROM cctns.t_fir_registration f JOIN cctns_scope.station_scope s ON s.ps_cd = f.ps_cd WHERE s.node_path <@ ANY($1::ltree[])`,
    [paths],
  );
  return new Set(r.map((x) => x.id));
}

export async function stationsInScope(db: QueryDb, paths: string[]): Promise<Set<string>> {
  const r = await q<{ ps: string }>(db.owner, `SELECT ps_cd AS ps FROM cctns_scope.station_scope WHERE node_path <@ ANY($1::ltree[])`, [paths]);
  return new Set(r.map((x) => x.ps));
}

export function pgClient(url: string): pg.Client {
  const c = new pg.Client({ connectionString: url });
  c.on("notice", () => undefined);
  return c;
}
