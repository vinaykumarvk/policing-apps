#!/usr/bin/env node
// ADR-006 Phase 6, P6-02 (D-P6-2, R-P6-1): dry-run-first import of Knowledge role grants into
// platform.platform_app_role (audience knowledge) for Knowledge users who already have a platform account.
//
//   node scripts/adr006-p6/import-kb-users.mjs --source-url <ENV_VAR_NAME> [--platform-url <ENV_VAR_NAME>] [--apply]
//
// Source: Knowledge (Generic-RAG-app 001_foundation) user_account.username is the platform username, status 'ACTIVE'
// is active, roles are user_role → role.name. password_hash is never read. CLI, JSON report and exit codes: see
// import-users-core.mjs.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runImport } from "./import-users-core.mjs";

/** Knowledge default roles (001_foundation.sql). */
export const KB_ROLE_CATALOGUE = ["admin", "editor", "viewer"];

export const KB_SOURCE_SQL = `SELECT ua.username, (ua.status = 'ACTIVE') AS is_active, r.name AS role_key
  FROM user_account ua
  LEFT JOIN user_role ur ON ur.user_id = ua.user_id
  LEFT JOIN role r ON r.role_id = ur.role_id
 ORDER BY ua.username, r.name`;

export const KB_IMPORT = {
  name: "import-kb-users",
  audience: "knowledge",
  catalogue: KB_ROLE_CATALOGUE,
  sourceSql: KB_SOURCE_SQL,
};

export const run = (argv, deps) => runImport(KB_IMPORT, argv, deps);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
