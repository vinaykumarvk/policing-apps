#!/usr/bin/env node
// ADR-006 Phase 6, P6-02 (D-P6-2, R-P6-1): dry-run-first import of IQW role grants into platform.platform_app_role
// (audience iqw) for IQW users who already have a platform account.
//
//   node scripts/adr006-p6/import-iqw-users.mjs --source-url <ENV_VAR_NAME> [--platform-url <ENV_VAR_NAME>] [--apply]
//
// Source: IQW users (compliant-parser models.User): employee_id is the platform username, role is the role key,
// is_active the active flag. Only those three columns are read (never password_hash). CLI, JSON report and exit codes:
// see import-users-core.mjs.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runImport } from "./import-users-core.mjs";

/** IQW UserRole (compliant-parser models.py). */
export const IQW_ROLE_CATALOGUE = ["Senior_Command", "Zone_Officer", "SHO", "IO", "Clerk", "AI_Admin", "System_Admin"];

export const IQW_SOURCE_SQL = `SELECT employee_id AS username, is_active, role AS role_key
  FROM users
 ORDER BY employee_id`;

export const IQW_IMPORT = {
  name: "import-iqw-users",
  audience: "iqw",
  catalogue: IQW_ROLE_CATALOGUE,
  sourceSql: IQW_SOURCE_SQL,
};

export const run = (argv, deps) => runImport(IQW_IMPORT, argv, deps);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
