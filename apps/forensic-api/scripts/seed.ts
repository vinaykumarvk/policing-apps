/**
 * Seed script for Forensic API.
 * Run: npx tsx scripts/seed.ts (from apps/forensic-api)
 */
import { query, pool } from "../src/db";
import { hashPassword } from "../src/auth";
import { applyHierarchyBackfill } from "@puda/api-core";

async function seed() {
  console.log("[SEED] Starting Forensic API seed...");

  // 1. Organization units
  const units = [
    { name: "Headquarters", code: "HQ" },
    { name: "District 1", code: "DIST-1" },
    { name: "District 2", code: "DIST-2" },
  ];
  for (const u of units) {
    await query(
      `INSERT INTO organization_unit (unit_id, name, code)
       VALUES (gen_random_uuid(), $1, $2)
       ON CONFLICT (code) DO NOTHING`,
      [u.name, u.code],
    );
  }
  console.log("[SEED] Organization units created");

  // 1a. AP demo units (AP KAVACH FR-008, AT-FR008-09: records attached to Guntur and Krishna stations). Codes are the
  //     unit_key of deploy/hierarchy/org-unit-map.csv; hierarchy_path is set only by the reviewed backfill
  //     (applyHierarchyBackfill, scripts/migrate.ts), never here.
  const apUnits = [
    { name: "Guntur District Police Office (AP)", code: "AP-GNT-DIST" },
    { name: "Guntur PS 01 (AP)", code: "AP-GNT-PS01" },
    { name: "Guntur PS 05 (AP)", code: "AP-GNT-PS05" },
    { name: "Guntur PS 02 (AP)", code: "AP-GNT-PS02" },
    { name: "Palnadu PS 01 (AP)", code: "AP-PLN-PS01" },
    { name: "Krishna PS 01 (AP)", code: "AP-KRS-PS01" },
  ];
  for (const u of apUnits) {
    await query(
      `INSERT INTO organization_unit (unit_id, name, code)
       VALUES (gen_random_uuid(), $1, $2)
       ON CONFLICT (code) DO NOTHING`,
      [u.name, u.code],
    );
  }
  console.log("[SEED] AP demo organization units created");
  // FR-008 §10.2: map the units just created to their hierarchy nodes (deploy/hierarchy/org-unit-map.csv). On a fresh
  // install the order is migrate → seed, so the backfill in scripts/migrate.ts ran before these units existed.
  // Idempotent (only hierarchy_path, only when it differs); an unknown node_code aborts the seed.
  await applyHierarchyBackfill(pool, "forensic", { log: (m) => console.log(`[SEED] ${m}`) });

  // 2. Roles (use existing roles from init migration, ensure they exist)
  const roles = ["FORENSIC_ANALYST", "SUPERVISOR", "ADMINISTRATOR", "LEGAL_ADVISOR"];
  for (const rk of roles) {
    await query(
      `INSERT INTO role (role_id, role_key, display_name, description)
       VALUES (gen_random_uuid(), $1, $2, $3)
       ON CONFLICT (role_key) DO NOTHING`,
      [rk, rk, rk],
    );
  }
  console.log("[SEED] Roles ensured");

  // Get HQ unit_id
  const hqResult = await query(`SELECT unit_id FROM organization_unit WHERE code = 'HQ' LIMIT 1`);
  const hqUnitId = hqResult.rows[0]?.unit_id || null;

  // 3. Users
  const users = [
    { username: "admin", password: "password", fullName: "Admin User", userType: "OFFICER", roleMappings: ["ADMINISTRATOR"] },
    { username: "examiner1", password: "password", fullName: "Examiner One", userType: "OFFICER", roleMappings: ["FORENSIC_ANALYST"] },
    { username: "supervisor1", password: "password", fullName: "Supervisor One", userType: "OFFICER", roleMappings: ["SUPERVISOR"] },
  ];

  // Platform SSO landing identity: matches the platform persona username so
  // /api/v1/auth/platform-sso resolves this user (there is no fallback
  // account; an unmatched platform user is refused). Shares the demo password of the seed users above.
  users.push({
    username: "forensic.analyst",
    password: users[0].password,
    fullName: "Forensic Analyst",
    userType: "OFFICER",
    roleMappings: ["FORENSIC_ANALYST"],
  });

  for (const u of users) {
    const hash = await hashPassword(u.password);
    const result = await query(
      `INSERT INTO user_account (user_id, username, password_hash, full_name, user_type, unit_id, is_active)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, true)
       ON CONFLICT (username) DO NOTHING
       RETURNING user_id`,
      [u.username, hash, u.fullName, u.userType, hqUnitId],
    );

    if (result.rows.length > 0) {
      const userId = result.rows[0].user_id;
      for (const roleKey of u.roleMappings) {
        await query(
          `INSERT INTO user_role (user_id, role_id)
           SELECT $1, role_id FROM role WHERE role_key = $2
           ON CONFLICT DO NOTHING`,
          [userId, roleKey],
        );
      }
      console.log(`[SEED] Created user: ${u.username}`);
    } else {
      console.log(`[SEED] User already exists: ${u.username}`);
    }
  }

  console.log("[SEED] Forensic API seed complete!");
}

seed()
  .catch((err) => { console.error("[SEED] Fatal error:", err); process.exit(1); })
  .finally(() => pool.end());
