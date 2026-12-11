// Platform admin bootstrap and demo users: the bootstrap hooks of the platform-api migration manifest
// (src/migration-manifest.ts; ADR-006 Phase 3 D-P3-4 — formerly the tail of src/migrate-runner.ts). The api-core
// migration entry point runs them after the migrations and seeds, in this order: bootstrapAdmin, ensureDemoAdmin,
// ensureDemoScopedUsers. Bootstrap credentials arrive via environment (Secret Manager in cloud) and are never logged.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { generateTotpSecret, hashPassword } from "../auth/crypto";
import { findRoleTemplate } from "../auth/role-templates";

// DEMO MODE ONLY: one properly-scoped user per domain persona, built verbatim
// from the role templates so each PASSES the real (un-overridden) per-app launch
// entitlement check. Because the ABAC org check is an exact match, no single user
// can launch every app — this is the correct security model: a forensic analyst
// launches Forensic, an intelligence analyst launches Social Media, etc.
export async function ensureDemoScopedUsers(pool: Pool): Promise<void> {
  const password = process.env.PLATFORM_DEMO_ADMIN_PASSWORD;
  if (!password) {
    return;
  }
  const scoped: Array<{ username: string; templateId: string }> = [
    { username: "dopams.operator", templateId: "pilot_operator" },
    { username: "forensic.analyst", templateId: "forensic_analyst" },
    { username: "intel.analyst", templateId: "intelligence_analyst" },
    { username: "io.officer", templateId: "investigating_officer" },
  ];
  for (const entry of scoped) {
    await ensureScopedUser(pool, entry, password);
  }
}

async function ensureScopedUser(
  pool: Pool,
  entry: { username: string; templateId: string },
  password: string,
): Promise<void> {
  const existing = await pool.query("SELECT 1 FROM platform.platform_user WHERE username = $1", [
    entry.username,
  ]);
  if (existing.rowCount) {
    return;
  }
  const template = findRoleTemplate(entry.templateId);
  if (!template) {
    throw new Error(`scoped demo template missing: ${entry.templateId}`);
  }
  const userId = `user-${randomUUID()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO platform.platform_user
         (user_id, username, password_hash, totp_secret, display_name, persona,
          tenant_id, org_id, unit_ids, org_scope, jurisdiction, clearance,
          assignment, purpose_allowed, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'active')`,
      [
        userId,
        entry.username,
        hashPassword(password),
        generateTotpSecret(),
        template.label,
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
    for (const entitlement of template.entitlements) {
      await client.query(
        `INSERT INTO platform.platform_user_entitlement (user_id, module, domain, permissions)
         VALUES ($1, $2, $3, $4)`,
        [userId, entitlement.module, entitlement.domain, [...entitlement.permissions]],
      );
    }
    await client.query("COMMIT");
    console.log(`migrate-runner: created scoped demo user ${entry.username} (${entry.templateId})`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function ensureDemoAdmin(pool: Pool): Promise<void> {
  // DEMO MODE ONLY: creates a well-known "admin" account with the password
  // from PLATFORM_DEMO_ADMIN_PASSWORD (state pilot profile + user:manage).
  // One admin per state: admin (Punjab), admin-kerala, admin-telangana.
  // Remove the env var and disable the accounts before handling real data.
  const password = process.env.PLATFORM_DEMO_ADMIN_PASSWORD;
  if (!password) {
    return;
  }
  const demoAdmins: Array<{ username: string; displayName: string; templateId: string }> = [
    { username: "admin", displayName: "Demo Administrator (Punjab)", templateId: "pilot_operator" },
    {
      username: "admin-kerala",
      displayName: "Demo Administrator (Kerala)",
      templateId: "kerala_pilot_operator",
    },
    {
      username: "admin-telangana",
      displayName: "Demo Administrator (Telangana)",
      templateId: "telangana_pilot_operator",
    },
  ];
  for (const demoAdmin of demoAdmins) {
    await ensureDemoAdminUser(pool, demoAdmin, password);
  }
}

async function ensureDemoAdminUser(
  pool: Pool,
  demoAdmin: { username: string; displayName: string; templateId: string },
  password: string,
): Promise<void> {
  const existing = await pool.query("SELECT 1 FROM platform.platform_user WHERE username = $1", [
    demoAdmin.username,
  ]);
  if (existing.rowCount) {
    return;
  }
  const template = findRoleTemplate(demoAdmin.templateId);
  if (!template) {
    throw new Error(`demo admin template missing: ${demoAdmin.templateId}`);
  }
  const knowledgeCaseId = template.assignment.case_ids[0];
  const userId = `user-${randomUUID()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO platform.platform_user
         (user_id, username, password_hash, totp_secret, display_name, persona,
          tenant_id, org_id, unit_ids, org_scope, jurisdiction, clearance,
          assignment, purpose_allowed, status)
       VALUES ($1, $2, $3, $4, $5, 'platform_admin', $6, $7, $8, $9, $10, $11, $12, $13, 'active')`,
      [
        userId,
        demoAdmin.username,
        hashPassword(password),
        // TOTP secret is stored (column is NOT NULL) but unused in demo mode.
        generateTotpSecret(),
        demoAdmin.displayName,
        template.tenantId,
        template.orgId,
        [...template.unitIds, "platform-administration"],
        template.orgScope,
        JSON.stringify(template.jurisdiction),
        JSON.stringify({ level: "secret", compartments: ["platform_admin", "casework", "intelligence"] }),
        JSON.stringify(template.assignment),
        [...new Set([...template.purposeAllowed, "case_review", "intelligence_analysis"])],
      ],
    );
    const entitlements: Array<[string, string, string[]]> = [
      ["platform_admin", "platform", ["registry:read", "health:read", "user:manage"]],
      ...template.entitlements.map(
        (entitlement): [string, string, string[]] => [
          entitlement.module,
          entitlement.domain,
          [...entitlement.permissions],
        ],
      ),
      ["knowledge", "knowledge", ["query:case-summary"]],
    ];
    for (const [module, domain, permissions] of entitlements) {
      await client.query(
        `INSERT INTO platform.platform_user_entitlement (user_id, module, domain, permissions)
         VALUES ($1, $2, $3, $4)`,
        [userId, module, domain, permissions],
      );
    }
    await client.query("COMMIT");
    console.log(
      `migrate-runner: created demo admin user ${demoAdmin.username} (case ${knowledgeCaseId ?? "n/a"})`,
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function bootstrapAdmin(pool: Pool): Promise<void> {
  const password = process.env.PLATFORM_ADMIN_BOOTSTRAP_PASSWORD;
  const totpSecret = process.env.PLATFORM_ADMIN_TOTP_SECRET;
  if (!password || !totpSecret) {
    return;
  }
  const existing = await pool.query("SELECT 1 FROM platform.platform_user LIMIT 1");
  if (existing.rowCount) {
    await ensureAdminUserManage(pool);
    return;
  }

  const userId = `user-${randomUUID()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO platform.platform_user
         (user_id, username, password_hash, totp_secret, display_name, persona,
          tenant_id, org_id, unit_ids, org_scope, jurisdiction, clearance,
          assignment, purpose_allowed, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'active')`,
      [
        userId,
        process.env.PLATFORM_ADMIN_USERNAME ?? "platform-admin",
        hashPassword(password),
        totpSecret,
        "Platform Administrator",
        "platform_admin",
        "punjab-police",
        // Pilot-fixture org/assignment context: the registry entitlement
        // requests pin these values, so the bootstrap admin can exercise the
        // dopams/iqw pilot flows. Real users get their own org rows later.
        "mohali-district",
        ["narcotics-cell-mohali", "desk-mohali", "platform-administration"],
        "unit",
        JSON.stringify({
          country: "IN",
          state: "PB",
          districts: ["SAS Nagar"],
          police_stations: ["Phase-8"],
          scope: "station",
        }),
        JSON.stringify({ level: "secret", compartments: ["platform_admin", "casework", "intelligence"] }),
        JSON.stringify({
          case_ids: ["CASE-DOPAMS-001"],
          queue_ids: ["desk-mohali-intake"],
          evidence_ids: ["EVID-DOPAMS-001"],
          jurisdiction_wide: false,
          domain_wide: false,
        }),
        ["investigation", "complaint_intake", "case_review", "intelligence_analysis"],
      ],
    );
    const entitlements: Array<[string, string, string[]]> = [
      ["platform_admin", "platform", ["registry:read", "health:read", "user:manage"]],
      ["dopams", "dopams", ["case:read", "evidence:metadata-read"]],
      ["iqw", "iqw", ["complaint:read", "task:queue-read"]],
      ["forensic", "forensic", ["evidence:metadata-read"]],
      ["social_media", "social_media", ["content:metadata-read", "trend:read"]],
      ["knowledge", "knowledge", ["query:case-summary"]],
    ];
    for (const [module, domain, permissions] of entitlements) {
      await client.query(
        `INSERT INTO platform.platform_user_entitlement (user_id, module, domain, permissions)
         VALUES ($1, $2, $3, $4)`,
        [userId, module, domain, permissions],
      );
    }
    await client.query("COMMIT");
    console.log("migrate-runner: bootstrapped initial admin user");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ADR-006 D-P5-1: the bootstrap platform admin holds reviewer + viewer on entity-registry and viewer on read-models
 * (platform_app_role, the source of the access token's roles). Runs on every migration entry point after bootstrapAdmin;
 * idempotent (ON CONFLICT DO NOTHING keeps the first granted_at); a no-op when that user does not exist.
 */
export const ADMIN_ENTITY_ROLES: ReadonlyArray<readonly [audience: string, roleKey: string]> = [
  ["entity-registry", "reviewer"],
  ["entity-registry", "viewer"],
  ["read-models", "viewer"],
];
export const ADMIN_ENTITY_ROLES_GRANTED_BY = "bootstrap:adr006-p5";

export async function ensureAdminEntityRoles(pool: Pool): Promise<number> {
  const username = process.env.PLATFORM_ADMIN_USERNAME ?? "platform-admin";
  let granted = 0;
  for (const [audience, roleKey] of ADMIN_ENTITY_ROLES) {
    const result = await pool.query(
      `INSERT INTO platform.platform_app_role (user_id, audience, role_key, granted_by)
       SELECT u.user_id, $2, $3, $4 FROM platform.platform_user u
        WHERE u.username = $1 AND u.persona = 'platform_admin'
       ON CONFLICT (user_id, audience, role_key) DO NOTHING`,
      [username, audience, roleKey, ADMIN_ENTITY_ROLES_GRANTED_BY],
    );
    granted += result.rowCount ?? 0;
  }
  if (granted > 0) {
    console.log(`migrate-runner: granted ${granted} entity-registry/read-models role(s) to bootstrap admin`);
  }
  return granted;
}

async function ensureAdminUserManage(pool: Pool): Promise<void> {
  // Idempotent upgrade path: the bootstrap admin on databases seeded before
  // user management existed gains the user:manage permission.
  const username = process.env.PLATFORM_ADMIN_USERNAME ?? "platform-admin";
  const result = await pool.query(
    `UPDATE platform.platform_user_entitlement e
        SET permissions = array_append(e.permissions, 'user:manage')
       FROM platform.platform_user u
      WHERE u.user_id = e.user_id
        AND u.username = $1
        AND e.domain = 'platform'
        AND NOT ('user:manage' = ANY (e.permissions))`,
    [username],
  );
  if (result.rowCount) {
    console.log("migrate-runner: granted user:manage to bootstrap admin");
  }
}
