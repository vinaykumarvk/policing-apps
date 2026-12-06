/**
 * TEST-ONLY fixtures shared by the dopams / forensic / social-media FR-012 suites (signoff, delegation, legacy-gate,
 * legal-mappings-read, subject-signoff). Imported by relative path (like packages/api-core/src/__tests__/fr008-scope-suite.ts);
 * NOT exported from the package index and never used by production code.
 *
 * Keys are generated per run in memory (only the public JWK reaches the app through PLATFORM_TOKEN_PUBLIC_KEYS);
 * passwords are random per run. Officers sign through a real platform-SSO session (launch token j + postings), so the
 * signer's rank / node come only from verified claims (AMB-17).
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { mintDelegationToken, type Audience, type PostingClaim } from "@policing-platform/authz";
import {
  generateTestKeyPair,
  launchClaims,
  publicKeysJson,
  signLaunch,
  type TestKeyPair,
} from "../../../authz/src/__tests__/helpers";

export type { TestKeyPair };
export { generateTestKeyPair, publicKeysJson, signLaunch, launchClaims };

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

/** Basis that passes VAL-013 (≥ 20 chars) and the DB word rule. */
export const GOOD_BASIS = "Verified the source records and the statute text against the case diary";
/** 19 characters → 400 VALIDATION_ERROR (request schema). */
export const SHORT_BASIS = "too short basis 19c";
/** ≥ 20 characters of punctuation/digits → 400 AI_SIGNOFF_BASIS_INVALID (DB word rule). */
export const PUNCT_BASIS = "1234567890 !!!! ---- 99";

export function posting(path: string, rankLevel: 1 | 2 | 3 | 4 | 5 | 6 | 7 = 4, rank = "SP", designation = "Superintendent of Police"): PostingClaim {
  return { path, rank, rank_level: rankLevel, designation };
}

/** organization_unit row with a hierarchy_path (seeded AP units), by code / name match. */
export async function unitByPath(query: QueryFn, path: string): Promise<{ unitId: string; path: string }> {
  const r = await query(`SELECT unit_id, hierarchy_path::text AS p FROM organization_unit WHERE hierarchy_path = $1::ltree LIMIT 1`, [path]);
  if (!r.rows[0]) throw new Error(`no organization_unit with hierarchy_path ${path} (seed + hierarchy backfill expected)`);
  return { unitId: r.rows[0].unit_id, path: r.rows[0].p };
}

/** Any seeded unit with a hierarchy path at or below `prefix` (deepest first). */
export async function anyUnitUnder(query: QueryFn, prefix = "ap"): Promise<{ unitId: string; path: string }> {
  const r = await query(
    `SELECT unit_id, hierarchy_path::text AS p FROM organization_unit WHERE hierarchy_path <@ $1::ltree ORDER BY nlevel(hierarchy_path) DESC, unit_id LIMIT 1`,
    [prefix],
  );
  if (!r.rows[0]) throw new Error(`no organization_unit under ${prefix}`);
  return { unitId: r.rows[0].unit_id, path: r.rows[0].p };
}

/** A local account (random password, never logged) with the given role keys; returns its id and username. */
export async function createLocalUser(
  query: QueryFn,
  o: { prefix: string; roleKeys: string[]; unitId?: string | null; userType?: string },
): Promise<{ userId: string; username: string }> {
  const username = `${o.prefix}-${randomUUID().slice(0, 8)}`.toLowerCase();
  const r = await query(
    `INSERT INTO user_account (username, password_hash, full_name, user_type, unit_id, is_active)
     VALUES ($1, $2, $1, $3, $4, TRUE) RETURNING user_id`,
    [username, `!disabled-${randomUUID()}`, o.userType ?? "OFFICER", o.unitId ?? null],
  );
  const userId = r.rows[0].user_id as string;
  for (const k of o.roleKeys) {
    await query(`INSERT INTO user_role (user_id, role_id) SELECT $1, role_id FROM role WHERE role_key = $2 ON CONFLICT DO NOTHING`, [userId, k]);
  }
  return { userId, username };
}

function cookieValue(setCookie: string | string[] | undefined, name: string): string | null {
  const all = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const c of all) {
    const m = new RegExp(`^${name}=([^;]+)`).exec(c);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

/**
 * Platform-SSO session for `username` with `postings` (launch-token j = posting paths). Returns the session JWT taken
 * from the HttpOnly cookie (the JSON body carries no token after AM-P05-M2); `inject` sends it back as that cookie
 * (the domain apps refuse `Authorization: Bearer` sessions, AM-PPB003).
 */
export async function ssoSession(
  app: FastifyInstance,
  pair: TestKeyPair,
  o: { appId: Exclude<Audience, "kavach">; cookieName: string; username: string; postings: PostingClaim[] },
): Promise<string> {
  const token = await signLaunch(
    launchClaims({ a: o.appId, u: o.username, j: o.postings.map((p) => p.path), postings: o.postings }),
    { key: pair.privateKey, kid: pair.kid },
  );
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/platform-sso", payload: { token } });
  if (res.statusCode !== 200) throw new Error(`platform-sso ${res.statusCode}: ${res.body}`);
  const fromCookie = cookieValue(res.headers["set-cookie"], o.cookieName);
  if (!fromCookie) throw new Error("platform-sso set no session cookie");
  return fromCookie;
}

/** Platform delegation token (aud = the app, EdDSA, typ dlg+jwt) — what kavach-api forwards after the exchange. */
export async function delegationToken(
  pair: TestKeyPair,
  o: { aud: Audience; username: string; postings: PostingClaim[]; roles?: string[]; ttlSeconds?: number; now?: Date },
): Promise<string> {
  const { token } = await mintDelegationToken(
    { username: o.username, postings: o.postings, roles: o.roles ?? ["sp"] },
    o.aud,
    pair.privateKey,
    pair.kid,
    o.now ?? new Date(),
    o.ttlSeconds ?? 300,
  );
  return token;
}

/** Session cookie of each domain app (the session JWT's iss / aud is the app id, LLD FR-015 D-6). */
export const SESSION_COOKIE_NAMES: Record<Exclude<Audience, "kavach">, string> = {
  dopams: "dopams_auth",
  forensic: "forensic_auth",
  "social-media": "sm_auth",
};

/** The domain session cookie for an app-local session JWT (iss = a domain app id); null for any other token. */
function sessionCookieOf(token: string): Record<string, string> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { iss?: unknown };
    const name = typeof claims.iss === "string" ? SESSION_COOKIE_NAMES[claims.iss as Exclude<Audience, "kavach">] : undefined;
    return name ? { [name]: token } : null;
  } catch {
    return null;
  }
}

/**
 * fastify inject with a credential. An app session JWT (iss = dopams | forensic | social-media) is sent as that app's
 * session cookie: the domain apps accept sessions only from the cookie (PPB-003, AM-PPB003). Any other token (platform
 * delegation token, or the foreign / malformed tokens of negative cases) is sent as `Authorization: Bearer`.
 */
export function inject(app: FastifyInstance, credential: string, method: string, url: string, payload?: unknown) {
  const cookies = sessionCookieOf(credential);
  return app.inject({
    method: method as "GET",
    url,
    ...(cookies ? { cookies } : { headers: { authorization: `Bearer ${credential}` } }),
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

/** Rows the gate wrote for a subject (ai_output, ai_signoff, ai_output_use) — read as the owner/superuser test login. */
export async function gateRows(query: QueryFn, subjectRef: string) {
  const outputs = await query(`SELECT output_id, status, requested_by, output_type FROM ai_output WHERE subject_ref = $1 ORDER BY created_at`, [subjectRef]);
  const signoffs = await query(
    `SELECT s.signoff_id, s.output_id, s.decision, s.signer_user_id, s.signer_rank_level, s.signer_node_path::text AS signer_node_path, s.basis
       FROM ai_signoff s JOIN ai_output o USING (output_id) WHERE o.subject_ref = $1 ORDER BY s.signed_at`,
    [subjectRef],
  );
  const uses = await query(`SELECT output_id, subject_ref FROM ai_output_use WHERE subject_ref = $1`, [subjectRef]);
  return { outputs: outputs.rows, signoffs: signoffs.rows, uses: uses.rows };
}

/**
 * Runtime-login probes (CAV-B05, FR-012-legacy §10 "gate probes as the runtime login", CAV-P02-D, TC-074) on the app's
 * own test DB without any extra connection string: one ROLLED-BACK transaction on the superuser test login that does
 * SET LOCAL ROLE <prefix>_runtime — the group role through which every <prefix>_api / <prefix>_worker login holds its
 * privileges (migrations-grants/grants.sql, re-applied by every migrate run; the tables stay owned by the migrating
 * login). No DDL and no ownership change, so the probe takes no table locks that could deadlock with suites running in
 * parallel. Each statement runs under its own SAVEPOINT, so a refusal (42501) never aborts the transaction and the
 * next probe sees the true outcome. Nothing persists.
 */
export async function asRuntimeLogin<T>(
  app: "dopams" | "forensic" | "social-media",
  fn: (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }) => Promise<T>,
): Promise<T> {
  const pg = (await import("pg")).default;
  const spec =
    app === "dopams"
      ? { envName: "DOPAMS_DATABASE_URL", role: "dopams_runtime", url: process.env.DOPAMS_DATABASE_URL }
      : app === "forensic"
        ? { envName: "FORENSIC_DATABASE_URL", role: "forensic_runtime", url: process.env.FORENSIC_DATABASE_URL }
        : { envName: "SM_DATABASE_URL", role: "sm_runtime", url: process.env.SM_DATABASE_URL };
  if (!spec.url) throw new Error(`${spec.envName} must point at the superuser test DB`);
  const c = new pg.Client({ connectionString: spec.url });
  await c.connect();
  let n = 0;
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL ROLE ${spec.role}`);
    return await fn({
      async query(sql: string, params: unknown[] = []) {
        const sp = `rt${++n}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const r = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return { rows: r.rows, rowCount: r.rowCount };
        } catch (e) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          throw e;
        }
      },
    });
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

/**
 * Test-only: age a PENDING output past its expiry and mark it EXPIRED, as the expiry sweep would after expires_at.
 * expires_at is immutable for every login (trg_ai_output_immutable), so the throwaway superuser test login skips the
 * triggers for this one statement (session_replication_role = replica, transaction-local). Security repair P12-R1.
 */
export async function forceExpireOutput(pool: { connect(): Promise<{ query: (sql: string, params?: unknown[]) => Promise<unknown>; release(): void }> }, outputId: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(`UPDATE ai_output SET expires_at = now() - interval '1 minute', status = 'EXPIRED' WHERE output_id = $1::uuid AND status = 'PENDING_REVIEW'`, [outputId]);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
