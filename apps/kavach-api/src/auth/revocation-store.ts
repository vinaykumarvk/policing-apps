// PPB-002 (AM-PPB002): the logout deny-list in the kavach database (kavach.session_revocation, migration 015), shared
// by every api replica. Replaces the in-process jti map that session.ts used to hold.
//   - revoke(jti, expMs): one row until the session's own expiry (≤ 15 min); a session already expired is not stored.
//   - isRevoked(jti): ONE primary-key lookup per authenticated request. No in-process cache, so a logout on any replica
//     is honoured by every replica from the commit of its INSERT on (propagation bound: 0 s).
//   - Expired rows are deleted opportunistically, at most once per cleanup interval (default 60 s) per process, from
//     both paths; the table never holds more than the revocations of the last 15 min plus one interval.
//   - Fail closed: a database error raises AuthStateUnavailableError (503 AUTH_STATE_UNAVAILABLE); the caller refuses
//     the request and never treats the session as live.
// Expiry comparisons use the app clock (the clock session.verify checks `exp` against), so an injected test clock and
// the token's exp stay consistent.
import { AuthStateUnavailableError } from "@puda/api-core";

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;

export interface RevocationStore {
  revoke(jti: string, expMs: number): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
  /** delete every expired row now; returns the number deleted */
  purgeExpired(): Promise<number>;
}

export const REVOCATION_CLEANUP_INTERVAL_MS = 60_000;

export function createPgRevocationStore(
  query: QueryFn,
  opts: { now?: () => number; cleanupIntervalMs?: number; onCleanupError?: (err: unknown) => void } = {},
): RevocationStore {
  const now = opts.now ?? (() => Date.now());
  const interval = opts.cleanupIntervalMs ?? REVOCATION_CLEANUP_INTERVAL_MS;
  let lastCleanup = 0;

  const purgeExpired = async (): Promise<number> => {
    const r = await query("DELETE FROM kavach.session_revocation WHERE expires_at <= to_timestamp($1::double precision / 1000)", [now()]);
    return r.rowCount ?? 0;
  };
  const maybePurge = () => {
    const t = now();
    if (t - lastCleanup < interval) return;
    lastCleanup = t;
    purgeExpired().catch((err) => opts.onCleanupError?.(err));
  };

  return {
    purgeExpired,
    async revoke(jti, expMs) {
      if (!jti || expMs <= now()) return; // an expired session is refused by verify anyway
      try {
        await query(
          `INSERT INTO kavach.session_revocation (jti, expires_at) VALUES ($1, to_timestamp($2::double precision / 1000))
           ON CONFLICT (jti) DO UPDATE SET expires_at = GREATEST(kavach.session_revocation.expires_at, EXCLUDED.expires_at)`,
          [jti, expMs],
        );
      } catch (err) {
        throw new AuthStateUnavailableError("session deny-list", err);
      }
      maybePurge();
    },
    async isRevoked(jti) {
      let r: { rows: any[] };
      try {
        r = await query(
          "SELECT 1 FROM kavach.session_revocation WHERE jti = $1 AND expires_at > to_timestamp($2::double precision / 1000)",
          [jti, now()],
        );
      } catch (err) {
        throw new AuthStateUnavailableError("session deny-list", err);
      }
      maybePurge();
      return r.rows.length > 0;
    },
  };
}
