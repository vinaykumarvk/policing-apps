/**
 * OAuth2 client store (LLD FR-003 D-3, CAV-B10): cctns_api.oauth_client, seeded at startup from CCTNS_SIM_CLIENTS.
 * Secret hashes: scrypt$<N>$<r>$<p>$<salt b64>$<hash b64> (N=16384, r=8, p=1, keylen 32); verification with
 * crypto.timingSafeEqual. Secrets and hashes are never logged.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, ScryptOptions } from "node:crypto";
import type pg from "pg";

/**
 * cctns.person.identifiers.read (ADR-006 P5 D-P5-2): GET /firs/{firId} adds unmasked mobile_no / uid_no to each person.
 * Only clients registered with it (CCTNS_SIM_CLIENTS) can obtain it.
 */
export const PERSON_IDENTIFIERS_SCOPE = "cctns.person.identifiers.read";
export const SCOPES = ["cctns.fir.read", "cctns.person.read", "cctns.changes.read", PERSON_IDENTIFIERS_SCOPE] as const;
export type Scope = (typeof SCOPES)[number];
export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;

export interface ClientSeed {
  client_id: string;
  client_secret_hash: string;
  scopes: Scope[];
}

const scrypt = (pw: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, keylen, opts, (e, k) => (e ? reject(e) : resolve(k))));

export async function hashSecret(secret: string, salt: Buffer = randomBytes(16)): Promise<string> {
  const N = 16384;
  const r = 8;
  const p = 1;
  const key = await scrypt(secret, salt, 32, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** Fixed dummy hash (of a random throwaway secret) so unknown clients cost one scrypt, like known ones (TC-004). */
let dummyHash: Promise<string> | null = null;
export function getDummyHash(): Promise<string> {
  if (!dummyHash) dummyHash = hashSecret(randomBytes(24).toString("hex"));
  return dummyHash;
}

export async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], "base64");
  const want = Buffer.from(parts[5], "base64");
  if (!(N > 1 && r > 0 && p > 0) || want.length === 0) return false;
  const got = await scrypt(secret, salt, want.length, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Upserts the configured clients; clients not in the list become inactive (D-3). */
export async function seedClients(pool: pg.Pool, clients: ClientSeed[]): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    for (const cl of clients) {
      await c.query(
        `INSERT INTO cctns_api.oauth_client (client_id, client_secret_hash, scopes, active, updated_at) VALUES ($1, $2, $3, true, now())
         ON CONFLICT (client_id) DO UPDATE SET client_secret_hash = EXCLUDED.client_secret_hash, scopes = EXCLUDED.scopes, active = true, updated_at = now()`,
        [cl.client_id, cl.client_secret_hash, cl.scopes],
      );
    }
    await c.query("UPDATE cctns_api.oauth_client SET active = false, updated_at = now() WHERE active AND NOT (client_id = ANY($1::text[]))", [clients.map((x) => x.client_id)]);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function findActiveClient(pool: pg.Pool, clientId: string): Promise<{ hash: string; scopes: string[] } | null> {
  if (!CLIENT_ID_RE.test(clientId)) return null;
  const r = await pool.query("SELECT client_secret_hash, scopes FROM cctns_api.oauth_client WHERE client_id = $1 AND active", [clientId]);
  return r.rowCount ? { hash: r.rows[0].client_secret_hash as string, scopes: r.rows[0].scopes as string[] } : null;
}

/** Active-flag lookup cached for `ttlMs` (default 30 s, D-3 / §4.2). */
export function activeCache(pool: pg.Pool, ttlMs: number) {
  const cache = new Map<string, { active: boolean; at: number }>();
  return async (clientId: string): Promise<boolean> => {
    const hit = cache.get(clientId);
    const now = Date.now();
    if (hit && ttlMs > 0 && now - hit.at < ttlMs) return hit.active;
    const r = await pool.query("SELECT active FROM cctns_api.oauth_client WHERE client_id = $1", [clientId]);
    const active = r.rowCount ? Boolean(r.rows[0].active) : false;
    cache.set(clientId, { active, at: now });
    return active;
  };
}
