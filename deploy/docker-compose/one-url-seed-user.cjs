// One-URL local stack (ADR-006 P2-06): creates the journey officer in the platform user store with a role for each of
// the four mounted audiences. Run by one-url-up.sh inside the platform-api container (its compiled helpers and pg):
//   docker compose exec -T -e ONE_URL_USER -e ONE_URL_PASSWORD platform-api node /app/one-url-seed-user.cjs
// The password arrives only through the environment and is stored only as the platform's scrypt hash; nothing is
// printed except the username. The second factor is the fixed OTP of PLATFORM_MFA_MODE=otp (PLATFORM_OTP_USERS lists
// this user); the officer persona is not platform_admin, so mfa-policy.ts allows it. Idempotent.
"use strict";
const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { hashPassword, generateTotpSecret } = require("./dist/apps/platform-api/src/auth/crypto");
const { findRoleTemplate } = require("./dist/apps/platform-api/src/auth/role-templates");

/** platform_app_role per audience (D-P1-4): an ordinary officer role from each domain's catalogue. */
const APP_ROLES = {
  dopams: "INVESTIGATING_OFFICER",
  forensic: "FORENSIC_ANALYST",
  "social-media": "INVESTIGATOR",
  kavach: "analyst",
};

async function main() {
  const username = (process.env.ONE_URL_USER || "oneurl.officer").trim();
  const password = process.env.ONE_URL_PASSWORD || "";
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) throw new Error("ONE_URL_USER is not a valid username");
  if (password.length < 12) throw new Error("ONE_URL_PASSWORD must be set (at least 12 characters)");
  const template = findRoleTemplate("investigating_officer");
  if (!template) throw new Error("role template investigating_officer missing");

  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT user_id FROM platform.platform_user WHERE username = $1", [username]);
    let userId = found.rows[0]?.user_id;
    if (userId) {
      await client.query(
        "UPDATE platform.platform_user SET password_hash = $2, status = 'active', updated_at = now() WHERE user_id = $1",
        [userId, hashPassword(password)],
      );
    } else {
      userId = `user-${randomUUID()}`;
      await client.query(
        `INSERT INTO platform.platform_user
           (user_id, username, password_hash, totp_secret, display_name, persona,
            tenant_id, org_id, unit_ids, org_scope, jurisdiction, clearance,
            assignment, purpose_allowed, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'active')`,
        [
          userId,
          username,
          hashPassword(password),
          generateTotpSecret(),
          "One-URL Officer",
          template.persona,
          template.tenantId,
          template.orgId,
          [...template.unitIds],
          template.orgScope,
          JSON.stringify(template.jurisdiction),
          JSON.stringify(template.clearance),
          JSON.stringify(template.assignment),
          [...template.purposeAllowed],
        ],
      );
      for (const e of template.entitlements) {
        await client.query(
          `INSERT INTO platform.platform_user_entitlement (user_id, module, domain, permissions)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [userId, e.module, e.domain, [...e.permissions]],
        );
      }
    }
    for (const [audience, roleKey] of Object.entries(APP_ROLES)) {
      await client.query(
        `INSERT INTO platform.platform_app_role (user_id, audience, role_key, granted_by)
         VALUES ($1, $2, $3, 'one-url-up') ON CONFLICT DO NOTHING`,
        [userId, audience, roleKey],
      );
    }
    await client.query("COMMIT");
    console.log(`one-url-seed: ${username} ready with roles for ${Object.keys(APP_ROLES).join(", ")}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`one-url-seed: FAILED ${error && error.message ? error.message : error}`);
  process.exit(1);
});
