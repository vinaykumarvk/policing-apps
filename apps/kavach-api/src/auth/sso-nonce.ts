// Single-use launch-token nonce for kavach (LLD FR-015 D-4; AT-FR015-08: parallel exchanges → exactly one success).
// The kavach DB has no sso_launch_nonce table (data model: schema-kavach.sql), so the consumed nonce is recorded as an
// append-only kavach.audit_event row (action "auth.platform_sso", request_id = jti) — which is also the exchange's
// NFR-5 audit record. A transaction-scoped advisory lock on the jti serialises concurrent exchanges of one token, so
// exactly one sees "not yet recorded" and inserts; every other one (in this or any other api replica) is a replay.
// Uses only the kavach_api runtime grants (SELECT, INSERT on kavach.audit_event).
import type { Pool } from "pg";
import type { LaunchClaims } from "@policing-platform/authz";

export const SSO_AUDIT_ACTION = "auth.platform_sso";
export const SSO_AUDIT_RESOURCE = "POST /api/v1/auth/platform-sso";

/** true when this call consumed the nonce; false when it was already used (replay). */
export async function consumeLaunchNonce(pool: Pool, claims: LaunchClaims): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 9615))", [`kavach-sso:${claims.n}`]);
    // launch tokens live 65 s at most (60 s + 5 s skew): a 2-hour look-back is ample and keeps the scan on the
    // (actor_user_id, created_at) index
    const seen = await client.query(
      `SELECT 1 FROM kavach.audit_event
        WHERE actor_user_id = $1 AND action = $2 AND request_id = $3 AND created_at > now() - interval '2 hours'
        LIMIT 1`,
      [claims.u, SSO_AUDIT_ACTION, claims.n],
    );
    if (seen.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `INSERT INTO kavach.audit_event (actor_user_id, action, resource, scope_paths, outcome, request_id, detail)
       VALUES ($1, $2, $3, $4::ltree[], 'ALLOWED', $5, $6::jsonb)`,
      [claims.u, SSO_AUDIT_ACTION, SSO_AUDIT_RESOURCE, claims.j, claims.n, JSON.stringify({ event: "platform_sso", jti: claims.n, persona: claims.p })],
    );
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
