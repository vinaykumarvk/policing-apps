// ADR-006 Phase 6, P6-02 (D-P6-2, R-P6-1): shared core of the dry-run-first IQW and Knowledge user imports
// (import-iqw-users.mjs, import-kb-users.mjs). Same CLI, reconciliation JSON, redaction and idempotent insert as
// scripts/adr006-p1/import-domain-roles.mjs, with the source query and role catalogue fixed per app:
//
//   node scripts/adr006-p6/import-<iqw|kb>-users.mjs --source-url <ENV_VAR_NAME> [--platform-url <ENV_VAR_NAME>] [--apply]
//
// --source-url and --platform-url take the NAME of an environment variable holding the connection string (platform
// defaults to DATABASE_URL); a literal URL is refused (exit 2) and no connection string is ever printed. Without --apply
// the run is read-only on both databases. The scripts never create platform users and never read or copy a password
// hash: the source query selects only username, active flag and role. Active source users with no platform account of
// the same username are reported (unmatched_users) so the operator creates them before cutover.
// stdout: { audience, mode, matched[{username,user_id,roles}], unmatched_users[{username,roles}],
//           unknown_roles[{role_key,users}], inactive_users[], applied {inserted, already_present} | null }
// Exit codes: 0 reconciliation printed, 2 usage error, 1 database error.
import {
  INSERT_SQL,
  PLATFORM_USERS_SQL,
  UsageError,
  redact,
} from "../adr006-p1/import-domain-roles.mjs";

export { INSERT_SQL, PLATFORM_USERS_SQL, UsageError, redact };

/** Same shape the platform store accepts (apps/platform-api/src/auth/app-role-store.ts ROLE_KEY_PATTERN). */
const ROLE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

export function parseArgs(argv) {
  const out = { sourceEnv: null, platformEnv: "DATABASE_URL", apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      return v;
    };
    if (arg === "--source-url") out.sourceEnv = value();
    else if (arg === "--platform-url") out.platformEnv = value();
    else if (arg === "--apply") out.apply = true;
    else throw new UsageError(`unknown argument ${JSON.stringify(String(arg).slice(0, 40))}`);
  }
  if (!out.sourceEnv) throw new UsageError("--source-url <ENV_VAR_NAME> is required");
  for (const [flag, name] of [["--source-url", out.sourceEnv], ["--platform-url", out.platformEnv]]) {
    // never echo the value: it may be a connection string pasted by mistake
    if (!ENV_NAME_PATTERN.test(name)) {
      throw new UsageError(`${flag} takes the NAME of an environment variable (e.g. IQW_DATABASE_URL), not a URL or value`);
    }
  }
  if (out.sourceEnv === out.platformEnv) throw new UsageError("--source-url and --platform-url must name different variables");
  return out;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pure reconciliation. sourceRows: [{username, is_active, role_key|null}] (one row per role held, or one null-role row
 * for a user without roles); platformUsers: [{user_id, username}]; catalogue: the app's role keys.
 */
export function reconcile({ audience, catalogue, sourceRows, platformUsers }) {
  const known = new Set(catalogue);
  const users = new Map();
  for (const row of sourceRows) {
    if (row.username === null || row.username === undefined || row.username === "") continue;
    const username = String(row.username);
    const entry = users.get(username) ?? { username, active: false, roles: new Set() };
    entry.active = entry.active || row.is_active === true;
    if (row.role_key !== null && row.role_key !== undefined) entry.roles.add(String(row.role_key));
    users.set(username, entry);
  }
  const platformByUsername = new Map(platformUsers.map((u) => [u.username, u.user_id]));
  const matched = [];
  const unmatched = [];
  const inactive = [];
  const unknown = new Map();
  for (const entry of [...users.values()].sort((a, b) => byText(a.username, b.username))) {
    if (!entry.active) {
      inactive.push(entry.username);
      continue;
    }
    const roles = [...entry.roles].sort(byText);
    const importable = roles.filter((r) => known.has(r) && ROLE_KEY_PATTERN.test(r));
    for (const r of roles.filter((x) => !importable.includes(x))) {
      unknown.set(r, [...(unknown.get(r) ?? []), entry.username]);
    }
    const userId = platformByUsername.get(entry.username);
    if (userId) matched.push({ username: entry.username, user_id: userId, roles: importable });
    else unmatched.push({ username: entry.username, roles });
  }
  return {
    audience,
    matched,
    unmatched_users: unmatched,
    unknown_roles: [...unknown.entries()]
      .sort(([a], [b]) => byText(a, b))
      .map(([role_key, holders]) => ({ role_key, users: holders })),
    inactive_users: inactive,
  };
}

/** The rows --apply writes: one (user_id, role_key) per matched known role. */
export function grantRows(report) {
  return report.matched.flatMap((m) => m.roles.map((role_key) => ({ user_id: m.user_id, role_key })));
}

async function defaultConnect(connectionString) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString });
  await client.connect();
  return { query: (sql, params) => client.query(sql, params), end: () => client.end() };
}

/**
 * Runs one import. spec = {name, audience, catalogue, sourceSql}. deps.connect(connectionString) →
 * {query(sql, params) → {rows, rowCount}, end()} is injectable so tests need no database. Returns the exit code.
 */
export async function runImport(spec, argv, deps = {}) {
  const env = deps.env ?? process.env;
  const connect = deps.connect ?? defaultConnect;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`${spec.name}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const sourceUrl = env[args.sourceEnv];
  const platformUrl = env[args.platformEnv];
  for (const [name, value] of [[args.sourceEnv, sourceUrl], [args.platformEnv, platformUrl]]) {
    if (!value) {
      stderr(`${spec.name}: environment variable ${name} is not set\n`);
      return 2;
    }
  }
  if (sourceUrl === platformUrl) {
    stderr(`${spec.name}: ${args.sourceEnv} and ${args.platformEnv} point at the same database\n`);
    return 2;
  }

  let source;
  let platform;
  try {
    source = await connect(sourceUrl);
    const sourceRows = (await source.query(spec.sourceSql, [])).rows;
    platform = await connect(platformUrl);
    const usernames = [...new Set(sourceRows.map((r) => r.username).filter((u) => typeof u === "string" && u !== ""))];
    const platformUsers = (await platform.query(PLATFORM_USERS_SQL, [usernames])).rows;
    const report = reconcile({ audience: spec.audience, catalogue: spec.catalogue, sourceRows, platformUsers });
    let applied = null;
    if (args.apply) {
      const rows = grantRows(report);
      await platform.query("BEGIN", []);
      try {
        const result = await platform.query(INSERT_SQL, [
          spec.audience,
          `import:${spec.audience}`,
          rows.map((r) => r.user_id),
          rows.map((r) => r.role_key),
        ]);
        await platform.query("COMMIT", []);
        const inserted = result.rowCount ?? 0;
        applied = { inserted, already_present: rows.length - inserted };
      } catch (error) {
        await platform.query("ROLLBACK", []).catch(() => {});
        throw error;
      }
    }
    const { audience, matched, unmatched_users, unknown_roles, inactive_users } = report;
    const out = {
      audience,
      mode: args.apply ? "apply" : "dry-run",
      matched,
      unmatched_users,
      unknown_roles,
      inactive_users,
      applied,
    };
    stdout(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? ` (${error.code})` : "";
    stderr(`${spec.name}: database error${code}: ${redact(error instanceof Error ? error.message : error)}\n`);
    return 1;
  } finally {
    await source?.end().catch(() => {});
    await platform?.end().catch(() => {});
  }
}
