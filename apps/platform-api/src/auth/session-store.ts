// Server-side platform session (ADR-006 Phase 1, D-P1-3; table platform.platform_session, migration 008).
//
// Login creates a row and the signed platform cookie carries its sid (a uuid). Every request that reads the session
// looks the sid up here: an unknown sid, a sid of another user or a revoked sid is no session at all. Logout revokes;
// POST /auth/reverify records reverified_at, from which the token endpoint derives the stepup_at claim (D-P1-5).
// Timestamps always come from the caller's clock (the gateway's `now`), so fake clocks drive every window in tests.
// Every SQL statement is parameterised.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface PlatformSessionRecord {
  sid: string;
  userId: string;
  createdAt: Date;
  lastSeenAt: Date;
  reverifiedAt: Date | null;
  revokedAt: Date | null;
}

export interface SessionStore {
  /** Inserts a new live session for `userId` (created_at = last_seen_at = at) and returns its sid (uuid). */
  create: (userId: string, at: Date) => Promise<string>;
  /** The row for `sid`, revoked or not; null when unknown or when `sid` is not a uuid. */
  get: (sid: string) => Promise<PlatformSessionRecord | null>;
  /** Moves last_seen_at forward on a live session. */
  touch: (sid: string, at: Date) => Promise<void>;
  /** Records a successful TOTP re-verification on a live session; false when the session is unknown or revoked. */
  markReverified: (sid: string, at: Date) => Promise<boolean>;
  /** Revokes a live session; false when it was unknown or already revoked (revoked_at is never moved). */
  revoke: (sid: string, at: Date) => Promise<boolean>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** A session that may be used: known, not revoked, and belonging to `userId`. */
export function isLiveSession(record: PlatformSessionRecord | null, userId: string): record is PlatformSessionRecord {
  return record !== null && record.revokedAt === null && record.userId === userId;
}

/** Process-local store for tests and gateway instances built without a database. */
export function createInMemorySessionStore(): SessionStore {
  const rows = new Map<string, PlatformSessionRecord>();
  const copy = (row: PlatformSessionRecord): PlatformSessionRecord => ({ ...row });
  return {
    create: async (userId, at) => {
      const sid = randomUUID();
      rows.set(sid, { sid, userId, createdAt: at, lastSeenAt: at, reverifiedAt: null, revokedAt: null });
      return sid;
    },
    get: async (sid) => {
      if (!isSessionId(sid)) return null;
      const row = rows.get(sid.toLowerCase());
      return row ? copy(row) : null;
    },
    touch: async (sid, at) => {
      const row = isSessionId(sid) ? rows.get(sid.toLowerCase()) : undefined;
      if (row && row.revokedAt === null && at > row.lastSeenAt) row.lastSeenAt = at;
    },
    markReverified: async (sid, at) => {
      const row = isSessionId(sid) ? rows.get(sid.toLowerCase()) : undefined;
      if (!row || row.revokedAt !== null) return false;
      row.reverifiedAt = at;
      return true;
    },
    revoke: async (sid, at) => {
      const row = isSessionId(sid) ? rows.get(sid.toLowerCase()) : undefined;
      if (!row || row.revokedAt !== null) return false;
      row.revokedAt = at;
      return true;
    },
  };
}

interface SessionRow {
  sid: string;
  user_id: string;
  created_at: Date;
  last_seen_at: Date;
  reverified_at: Date | null;
  revoked_at: Date | null;
}

export function createPgSessionStore(pool: Pool): SessionStore {
  return {
    create: async (userId, at) => {
      const sid = randomUUID();
      await pool.query(
        `INSERT INTO platform.platform_session (sid, user_id, created_at, last_seen_at)
         VALUES ($1, $2, $3, $3)`,
        [sid, userId, at],
      );
      return sid;
    },
    get: async (sid) => {
      if (!isSessionId(sid)) return null;
      const result = await pool.query<SessionRow>(
        `SELECT sid::text AS sid, user_id, created_at, last_seen_at, reverified_at, revoked_at
           FROM platform.platform_session WHERE sid = $1`,
        [sid],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        sid: row.sid,
        userId: row.user_id,
        createdAt: new Date(row.created_at),
        lastSeenAt: new Date(row.last_seen_at),
        reverifiedAt: row.reverified_at ? new Date(row.reverified_at) : null,
        revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      };
    },
    touch: async (sid, at) => {
      if (!isSessionId(sid)) return;
      await pool.query(
        `UPDATE platform.platform_session SET last_seen_at = $2
          WHERE sid = $1 AND revoked_at IS NULL AND last_seen_at < $2`,
        [sid, at],
      );
    },
    markReverified: async (sid, at) => {
      if (!isSessionId(sid)) return false;
      const result = await pool.query(
        `UPDATE platform.platform_session SET reverified_at = $2, last_seen_at = GREATEST(last_seen_at, $2)
          WHERE sid = $1 AND revoked_at IS NULL`,
        [sid, at],
      );
      return (result.rowCount ?? 0) > 0;
    },
    revoke: async (sid, at) => {
      if (!isSessionId(sid)) return false;
      const result = await pool.query(
        `UPDATE platform.platform_session SET revoked_at = $2 WHERE sid = $1 AND revoked_at IS NULL`,
        [sid, at],
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}
