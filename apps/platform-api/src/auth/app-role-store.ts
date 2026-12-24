// Platform-held domain roles (ADR-006 Phase 1, D-P1-4): platform.platform_app_role is the source of the roles[] claim
// of the per-audience access token (D-P1-1). Each audience is an ACCESS_TOKEN_AUDIENCES service id; a role_key is the domain's
// own role key (e.g. dopams "INVESTIGATOR"). Every statement is parameterised.
import type { Pool } from "pg";
import { isAccessTokenAudience, type AccessTokenAudience } from "../../../../packages/authz/src";

export const ROLE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export interface AppRoleGrant {
  userId: string;
  audience: AccessTokenAudience;
  roleKey: string;
  grantedAt: string;
  grantedBy: string | null;
}

export type GrantResult = "GRANTED" | "ALREADY_GRANTED" | "USER_NOT_FOUND";

export interface AppRoleStore {
  /** The user's role keys for one audience, sorted, de-duplicated. Unknown audience → []. */
  listRolesFor: (userId: string, audience: string) => Promise<string[]>;
  /** Every grant the user holds, across audiences (admin view). */
  listGrants: (userId: string) => Promise<AppRoleGrant[]>;
  /**
   * Throws AppRoleInputError for an unknown audience or a malformed role key. Idempotent: a second grant of the same
   * (user, audience, role) keeps the first granted_at/granted_by.
   */
  grant: (userId: string, audience: string, roleKey: string, grantedBy: string | null) => Promise<GrantResult>;
  /** Same input validation as grant; true when a row was removed. */
  revoke: (userId: string, audience: string, roleKey: string) => Promise<boolean>;
}

export class AppRoleInputError extends Error {
  constructor(readonly code: "AUDIENCE_UNKNOWN" | "ROLE_KEY_INVALID") {
    super(code);
    this.name = "AppRoleInputError";
  }
}

/**
 * ADR-006 D-P5-1: the platform audiences have fixed role keys (migrations 010 and 012 enforce the same in the table). The six
 * domain audiences keep the domain's own role keys (ROLE_KEY_PATTERN only).
 */
export const PLATFORM_AUDIENCE_ROLES: Readonly<Record<string, readonly string[]>> = {
  "entity-registry": ["viewer", "reviewer"],
  "read-models": ["viewer"],
  raise112: ["call_taker", "dispatcher", "first_responder", "investigating_officer", "supervisor", "command_centre", "administrator"],
};

/** Audiences that serve one police force: a user of another tenant gets no token, whatever roles were granted. */
export const AUDIENCE_TENANT: Partial<Record<AccessTokenAudience, string>> = { raise112: "telangana-police" };

function assertInput(audience: string, roleKey: string): void {
  if (!isAccessTokenAudience(audience)) throw new AppRoleInputError("AUDIENCE_UNKNOWN");
  if (!ROLE_KEY_PATTERN.test(roleKey)) throw new AppRoleInputError("ROLE_KEY_INVALID");
  const fixed = PLATFORM_AUDIENCE_ROLES[audience];
  if (fixed && !fixed.includes(roleKey)) throw new AppRoleInputError("ROLE_KEY_INVALID");
}

interface GrantRow {
  user_id: string;
  audience: AccessTokenAudience;
  role_key: string;
  granted_at: string;
  granted_by: string | null;
}

export function createPgAppRoleStore(pool: Pool): AppRoleStore {
  return {
    listRolesFor: async (userId, audience) => {
      if (!isAccessTokenAudience(audience)) return [];
      const result = await pool.query<{ role_key: string }>(
        `SELECT DISTINCT role_key FROM platform.platform_app_role
          WHERE user_id = $1 AND audience = $2
          ORDER BY role_key`,
        [userId, audience],
      );
      return result.rows.map((row) => row.role_key);
    },
    listGrants: async (userId) => {
      const result = await pool.query<GrantRow>(
        `SELECT user_id, audience, role_key, granted_by,
                to_char(granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS granted_at
           FROM platform.platform_app_role
          WHERE user_id = $1
          ORDER BY audience, role_key`,
        [userId],
      );
      return result.rows.map((row) => ({
        userId: row.user_id,
        audience: row.audience,
        roleKey: row.role_key,
        grantedAt: row.granted_at,
        grantedBy: row.granted_by,
      }));
    },
    grant: async (userId, audience, roleKey, grantedBy) => {
      assertInput(audience, roleKey);
      const result = await pool.query(
        `INSERT INTO platform.platform_app_role (user_id, audience, role_key, granted_by)
         SELECT u.user_id, $2, $3, $4 FROM platform.platform_user u WHERE u.user_id = $1
         ON CONFLICT (user_id, audience, role_key) DO NOTHING`,
        [userId, audience, roleKey, grantedBy],
      );
      if (result.rowCount) return "GRANTED";
      const exists = await pool.query("SELECT 1 FROM platform.platform_user WHERE user_id = $1", [userId]);
      return exists.rowCount ? "ALREADY_GRANTED" : "USER_NOT_FOUND";
    },
    revoke: async (userId, audience, roleKey) => {
      assertInput(audience, roleKey);
      const result = await pool.query(
        `DELETE FROM platform.platform_app_role WHERE user_id = $1 AND audience = $2 AND role_key = $3`,
        [userId, audience, roleKey],
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}
