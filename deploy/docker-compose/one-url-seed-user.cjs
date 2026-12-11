// One-URL local stack (ADR-006 P2-06): creates the journey officer in the platform user store with a role for each of
// the four mounted audiences, the Phase 5 entity-registry / read-models roles and a state posting (P5-06). Run by one-url-up.sh inside the platform-api container (its compiled helpers and pg):
//   docker compose exec -T -e ONE_URL_USER -e ONE_URL_PASSWORD platform-api node /app/one-url-seed-user.cjs
// The password arrives only through the environment and is stored only as the platform's scrypt hash; nothing is
// printed except the username. The second factor is the fixed OTP of PLATFORM_MFA_MODE=otp (PLATFORM_OTP_USERS lists
// this user); the officer persona is not platform_admin, so mfa-policy.ts allows it. Idempotent.
"use strict";
const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { hashPassword, generateTotpSecret } = require("./dist/apps/platform-api/src/auth/crypto");
const { findRoleTemplate } = require("./dist/apps/platform-api/src/auth/role-templates");

/**
 * platform_app_role grants (D-P1-4): an ordinary officer role from each domain's catalogue, plus (ADR-006 Phase 5,
 * D-P5-6) reviewer and viewer on entity-registry and viewer on read-models (the fixed keys of migration 010).
 * dopams also gets INTELLIGENCE_ANALYST: the entity journey creates a DOPAMS subject, and POST /api/v1/subjects is
 * guarded by INTELLIGENCE_ANALYST / SUPERVISORY_OFFICER / ADMINISTRATOR (apps/dopams-api/src/routes/subject.routes.ts).
 */
const APP_ROLES = [
  ["dopams", "INVESTIGATING_OFFICER"],
  ["dopams", "INTELLIGENCE_ANALYST"],
  ["forensic", "FORENSIC_ANALYST"],
  ["social-media", "INVESTIGATOR"],
  ["kavach", "analyst"],
  ["entity-registry", "reviewer"],
  ["entity-registry", "viewer"],
  ["read-models", "viewer"],
];

/**
 * D-P5-6: one ACTIVE posting at the state node "ap" (hierarchy_node AP, seeded by platform-api's migrate step). The
 * token's scope paths come from active postings; with none the registry and the read side show nothing. Role template
 * "analyst" is valid at any level (packages/authz/src/ap-roles.ts). effective_from is yesterday so the posting is
 * ACTIVE whatever the IST date is (posting-store.ts postingStatus).
 */
const STATE_NODE_ID = "AP";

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
    for (const [audience, roleKey] of APP_ROLES) {
      await client.query(
        `INSERT INTO platform.platform_app_role (user_id, audience, role_key, granted_by)
         VALUES ($1, $2, $3, 'one-url-up') ON CONFLICT DO NOTHING`,
        [userId, audience, roleKey],
      );
    }
    const node = await client.query("SELECT node_id FROM platform.hierarchy_node WHERE node_id = $1 AND path = 'ap'", [STATE_NODE_ID]);
    if (!node.rows[0]) throw new Error("hierarchy node AP (path ap) missing: platform-api's migrate step seeds it");
    const posted = await client.query(
      `SELECT 1 FROM platform.user_posting WHERE user_id = $1 AND node_id = $2 AND NOT is_additional_charge
         AND effective_from <= current_date AND (effective_to IS NULL OR effective_to >= current_date + 1)`,
      [userId, STATE_NODE_ID],
    );
    if (!posted.rows[0]) {
      await client.query(
        `INSERT INTO platform.user_posting (posting_id, user_id, node_id, role_template, is_additional_charge, effective_from, created_by)
         VALUES ($1, $2, $3, 'analyst', false, current_date - 1, 'one-url-up')`,
        [`posting-${randomUUID()}`, userId, STATE_NODE_ID],
      );
    }
    await client.query("COMMIT");
    const audiences = [...new Set(APP_ROLES.map(([a]) => a))];
    console.log(`one-url-seed: ${username} ready with roles for ${audiences.join(", ")} and a posting at ap`);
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
