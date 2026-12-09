#!/usr/bin/env node
// ADR-006 Phase 1, P1-02 (D-P1-4, risk R-P1-2): reconciled, dry-run-first import of one domain's user_role into
// platform.platform_app_role, so no officer loses access when domains read roles from the access token.
//
//   node scripts/adr006-p1/import-domain-roles.mjs --audience <id> --source-url <ENV_VAR_NAME>
//        [--platform-url <ENV_VAR_NAME>] [--apply]
//
// --source-url and --platform-url take the NAME of an environment variable holding the connection string (platform
// defaults to DATABASE_URL); a literal URL is refused and no connection string is ever printed. Without --apply the
// run is read-only on both databases (dry run). The reconciliation JSON goes to stdout:
//   { audience, mode, matched[], unmatched_users[], unknown_roles[], inactive_users[], applied }
// matched         active source users whose username equals a platform username exactly, with the importable roles
// unmatched_users active source users with no platform user of that exact username (nothing imported for them)
// unknown_roles   role keys held by active users that are not in the audience's role catalogue (never imported)
// inactive_users  source users with is_active = false (skipped)
// applied         null on a dry run; {inserted, already_present} with --apply (idempotent: ON CONFLICT DO NOTHING)
// Exit codes: 0 reconciliation printed, 2 usage error, 1 database error.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const AUDIENCES = ["dopams", "forensic", "social-media", "kavach", "iqw", "knowledge"];

/**
 * The role catalogue each domain ships (role rows created by its migrations: dopams 001_init; forensic 001_init +
 * 034_roles_immutability; social-media 001_init). Audiences without a user_role table have no import source.
 */
export const ROLE_CATALOGUE = {
  dopams: [
    "ADMINISTRATOR",
    "DISTRICT_OPERATOR",
    "INTELLIGENCE_ANALYST",
    "INVESTIGATING_OFFICER",
    "SUPERVISORY_OFFICER",
    "TOLL_FREE_OPERATOR",
    "ZONAL_OFFICER",
  ],
  forensic: [
    "ADMINISTRATOR",
    "AUDIT_OBSERVER",
    "CASE_MANAGER",
    "EXTERNAL_PARTNER",
    "FORENSIC_ANALYST",
    "LEGAL_ADVISOR",
    "LEGAL_REVIEWER",
    "QUALITY_ASSURANCE",
    "SUPERVISOR",
  ],
  "social-media": [
    "CONTROL_ROOM_OPERATOR",
    "EVIDENCE_CUSTODIAN",
    "INTELLIGENCE_ANALYST",
    "INVESTIGATOR",
    "LEGAL_REVIEWER",
    "PLATFORM_ADMINISTRATOR",
    "SUPERVISOR",
  ],
};

/** Same shape the platform store accepts (apps/platform-api/src/auth/app-role-store.ts ROLE_KEY_PATTERN). */
const ROLE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

export const SOURCE_SQL = `SELECT ua.username, ua.is_active, r.role_key
  FROM user_account ua
  LEFT JOIN user_role ur ON ur.user_id = ua.user_id
  LEFT JOIN role r ON r.role_id = ur.role_id
 ORDER BY ua.username, r.role_key`;

export const PLATFORM_USERS_SQL = `SELECT user_id, username FROM platform.platform_user WHERE username = ANY($1::text[])`;

export const INSERT_SQL = `INSERT INTO platform.platform_app_role (user_id, audience, role_key, granted_by)
SELECT t.user_id, $1, t.role_key, $2
  FROM unnest($3::text[], $4::text[]) AS t(user_id, role_key)
ON CONFLICT (user_id, audience, role_key) DO NOTHING`;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const out = { audience: null, sourceEnv: null, platformEnv: "DATABASE_URL", apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      return v;
    };
    if (arg === "--audience") out.audience = value();
    else if (arg === "--source-url") out.sourceEnv = value();
    else if (arg === "--platform-url") out.platformEnv = value();
    else if (arg === "--apply") out.apply = true;
    else throw new UsageError(`unknown argument ${JSON.stringify(arg.slice(0, 40))}`);
  }
  if (!out.audience) throw new UsageError("--audience is required");
  if (!AUDIENCES.includes(out.audience)) throw new UsageError(`--audience must be one of ${AUDIENCES.join(", ")}`);
  if (!ROLE_CATALOGUE[out.audience]) {
    throw new UsageError(`audience ${out.audience} has no domain user_role source to import from`);
  }
  if (!out.sourceEnv) throw new UsageError("--source-url <ENV_VAR_NAME> is required");
  for (const [flag, name] of [["--source-url", out.sourceEnv], ["--platform-url", out.platformEnv]]) {
    // never echo the value: it may be a connection string pasted by mistake
    if (!ENV_NAME_PATTERN.test(name)) {
      throw new UsageError(`${flag} takes the NAME of an environment variable (e.g. DOPAMS_DATABASE_URL), not a URL or value`);
    }
  }
  if (out.sourceEnv === out.platformEnv) throw new UsageError("--source-url and --platform-url must name different variables");
  return out;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pure reconciliation. sourceRows: [{username, is_active, role_key|null}] (one row per user_role, or one null-role
 * row for a user without roles); platformUsers: [{user_id, username}].
 */
export function reconcile({ audience, sourceRows, platformUsers }) {
  const catalogue = new Set(ROLE_CATALOGUE[audience] ?? []);
  const users = new Map();
  for (const row of sourceRows) {
    const entry = users.get(row.username) ?? { username: row.username, active: false, roles: new Set() };
    entry.active = entry.active || row.is_active === true;
    if (row.role_key !== null && row.role_key !== undefined) entry.roles.add(String(row.role_key));
    users.set(row.username, entry);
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
    const known = roles.filter((r) => catalogue.has(r) && ROLE_KEY_PATTERN.test(r));
    for (const r of roles.filter((x) => !known.includes(x))) {
      unknown.set(r, [...(unknown.get(r) ?? []), entry.username]);
    }
    const userId = platformByUsername.get(entry.username);
    if (userId) matched.push({ username: entry.username, user_id: userId, roles: known });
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

/** Removes anything URL-shaped from a message before it is printed. */
export function redact(message) {
  return String(message).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<redacted-url>");
}

async function defaultConnect(connectionString) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString });
  await client.connect();
  return { query: (sql, params) => client.query(sql, params), end: () => client.end() };
}

/**
 * Runs the import. deps.connect(connectionString) → {query(sql, params) → {rows, rowCount}, end()} is injectable so
 * tests need no database. Returns the exit code.
 */
export async function run(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const connect = deps.connect ?? defaultConnect;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`import-domain-roles: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const sourceUrl = env[args.sourceEnv];
  const platformUrl = env[args.platformEnv];
  for (const [name, value] of [[args.sourceEnv, sourceUrl], [args.platformEnv, platformUrl]]) {
    if (!value) {
      stderr(`import-domain-roles: environment variable ${name} is not set\n`);
      return 2;
    }
  }
  if (sourceUrl === platformUrl) {
    stderr(`import-domain-roles: ${args.sourceEnv} and ${args.platformEnv} point at the same database\n`);
    return 2;
  }

  let source;
  let platform;
  try {
    source = await connect(sourceUrl);
    const sourceRows = (await source.query(SOURCE_SQL, [])).rows;
    platform = await connect(platformUrl);
    const usernames = [...new Set(sourceRows.map((r) => r.username))];
    const platformUsers = (await platform.query(PLATFORM_USERS_SQL, [usernames])).rows;
    const report = reconcile({ audience: args.audience, sourceRows, platformUsers });
    let applied = null;
    if (args.apply) {
      const rows = grantRows(report);
      await platform.query("BEGIN", []);
      try {
        const result = await platform.query(INSERT_SQL, [
          args.audience,
          `import:${args.audience}`,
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
    stderr(`import-domain-roles: database error${code}: ${redact(error instanceof Error ? error.message : error)}\n`);
    return 1;
  } finally {
    await source?.end().catch(() => {});
    await platform?.end().catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
