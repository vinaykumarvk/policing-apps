// ADR-006 P6-02 (D-P6-2, R-P6-1): scripts/adr006-p6/import-iqw-users.mjs — IQW users(employee_id, role, is_active)
// → platform_app_role (audience iqw) for users who already have a platform account. Dry run by default, idempotent
// apply, unmatched/inactive/unknown reported, no user created, no hash read, no URL printed.
// No live database: run() takes an injected connect() (adr006-p6-import-fakes.mjs).
// Run: node --test scripts/__tests__/adr006-p6-import-*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IQW_IMPORT, IQW_ROLE_CATALOGUE, IQW_SOURCE_SQL, run } from "../adr006-p6/import-iqw-users.mjs";
import { BASE_ARGS, ENV, fakeDbs, invoke } from "./adr006-p6-import-fakes.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts/adr006-p6/import-iqw-users.mjs");

// Rows exactly as IQW_SOURCE_SQL returns them (one per IQW user).
const IQW_ROWS = [
  { username: "EMP001", is_active: true, role_key: "SHO" },
  { username: "EMP002", is_active: true, role_key: "IO" }, // no platform account
  { username: "EMP003", is_active: false, role_key: "Clerk" }, // inactive
  { username: "EMP005", is_active: true, role_key: "System_Admin" },
  { username: "EMP006", is_active: true, role_key: "Legacy_Role" }, // not in UserRole
];
const PLATFORM_USERS = [
  { user_id: "u-emp001", username: "EMP001" },
  { user_id: "u-emp005", username: "EMP005" },
  { user_id: "u-emp006", username: "EMP006" },
  { user_id: "u-other", username: "zz.other" },
];
const fake = (opts = {}) => fakeDbs({ sourceSql: IQW_SOURCE_SQL, sourceRows: IQW_ROWS, platformUsers: PLATFORM_USERS, ...opts });

test("catalogue is IQW UserRole; audience iqw", () => {
  assert.deepEqual(IQW_ROLE_CATALOGUE, ["Senior_Command", "Zone_Officer", "SHO", "IO", "Clerk", "AI_Admin", "System_Admin"]);
  assert.equal(IQW_IMPORT.audience, "iqw");
});

test("source SQL reads employee_id, role and is_active from users only — never password_hash", () => {
  assert.match(IQW_SOURCE_SQL, /employee_id AS username/);
  assert.match(IQW_SOURCE_SQL, /role AS role_key/);
  assert.match(IQW_SOURCE_SQL, /FROM users/);
  assert.doesNotMatch(IQW_SOURCE_SQL, /password|hash|\*/i);
});

test("dry run (default): matched, unmatched, inactive, unknown; nothing written", async () => {
  const f = fake();
  const { code, json } = await invoke(run, BASE_ARGS, f);
  assert.equal(code, 0);
  assert.deepEqual(json, {
    audience: "iqw",
    mode: "dry-run",
    matched: [
      { username: "EMP001", user_id: "u-emp001", roles: ["SHO"] },
      { username: "EMP005", user_id: "u-emp005", roles: ["System_Admin"] },
      { username: "EMP006", user_id: "u-emp006", roles: [] },
    ],
    unmatched_users: [{ username: "EMP002", roles: ["IO"] }],
    unknown_roles: [{ role_key: "Legacy_Role", users: ["EMP006"] }],
    inactive_users: ["EMP003"],
    applied: null,
  });
  assert.deepEqual(f.grants(), []);
  assert.ok(!f.log.some((l) => /INSERT|BEGIN/.test(l.sql)), "a dry run issues no write");
});

test("--apply grants exactly the matched known roles; re-apply is a no-op", async () => {
  const f = fake();
  const first = await invoke(run, [...BASE_ARGS, "--apply"], f);
  assert.equal(first.code, 0);
  assert.equal(first.json.mode, "apply");
  assert.deepEqual(first.json.applied, { inserted: 2, already_present: 0 });
  assert.deepEqual(f.grants(), ["u-emp001:SHO", "u-emp005:System_Admin"]);
  assert.ok([...f.appRoles.values()].every((r) => r.audience === "iqw" && r.granted_by === "import:iqw"));
  const second = await invoke(run, [...BASE_ARGS, "--apply"], f);
  assert.deepEqual(second.json.applied, { inserted: 0, already_present: 2 });
  assert.deepEqual(f.grants(), ["u-emp001:SHO", "u-emp005:System_Admin"]);
});

test("an insert failure rolls back, exits 1 and prints no URL", async () => {
  const f = fake({ failInsert: true });
  const { code, out, err } = await invoke(run, [...BASE_ARGS, "--apply"], f);
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.ok(f.log.some((l) => l.sql === "ROLLBACK"));
  assert.doesNotMatch(err, /postgres:\/\//);
  assert.match(err, /<redacted-url>/);
});

test("a literal URL is refused with exit 2 and not echoed; unset variable exit 2", async () => {
  const lit = await invoke(run, ["--source-url", "postgres://x@127.0.0.1/y", "--platform-url", "PLATFORM_DATABASE_URL"], fake());
  assert.equal(lit.code, 2);
  assert.doesNotMatch(lit.err, /postgres:\/\//);
  const unset = await invoke(run, BASE_ARGS, fake(), { PLATFORM_DATABASE_URL: ENV.PLATFORM_DATABASE_URL });
  assert.equal(unset.code, 2);
  assert.match(unset.err, /SRC_DATABASE_URL is not set/);
  const same = await invoke(run, BASE_ARGS, fake(), { SRC_DATABASE_URL: "fake://x", PLATFORM_DATABASE_URL: "fake://x" });
  assert.equal(same.code, 2);
});

test("CLI process: a literal --source-url URL exits 2 with nothing on stdout", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--source-url", "postgres://x@127.0.0.1/y", "--platform-url", "P_DB"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.doesNotMatch(r.stderr, /postgres:\/\//);
});
