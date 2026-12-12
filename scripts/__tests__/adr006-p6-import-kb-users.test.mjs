// ADR-006 P6-02 (D-P6-2, R-P6-1): scripts/adr006-p6/import-kb-users.mjs — Knowledge user_account(username,
// status ACTIVE = active) + user_role/role.name → platform_app_role (audience knowledge) for users who already have a
// platform account. Dry run by default, idempotent apply, no user created, no hash read, no URL printed.
// No live database: run() takes an injected connect() (adr006-p6-import-fakes.mjs).
// Run: node --test scripts/__tests__/adr006-p6-import-*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KB_IMPORT, KB_ROLE_CATALOGUE, KB_SOURCE_SQL, run } from "../adr006-p6/import-kb-users.mjs";
import { grantRows, parseArgs, reconcile, UsageError } from "../adr006-p6/import-users-core.mjs";
import { BASE_ARGS, fakeDbs, invoke } from "./adr006-p6-import-fakes.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts/adr006-p6/import-kb-users.mjs");

// Rows exactly as KB_SOURCE_SQL returns them: one per user_role (null role for a user without roles).
const KB_ROWS = [
  { username: "alice", is_active: true, role_key: "admin" },
  { username: "bob", is_active: true, role_key: "viewer" }, // no platform account
  { username: "carol", is_active: false, role_key: "editor" }, // status DISABLED
  { username: "dave", is_active: true, role_key: "auditor" }, // not in the catalogue
  { username: "dave", is_active: true, role_key: "editor" },
  { username: "dave", is_active: true, role_key: "viewer" },
  { username: "erin", is_active: true, role_key: null }, // no roles, no platform account
];
const PLATFORM_USERS = [
  { user_id: "u-alice", username: "alice" },
  { user_id: "u-dave", username: "dave" },
  { user_id: "u-carol", username: "carol" },
  { user_id: "u-other", username: "zz.other" },
];
const fake = (opts = {}) => fakeDbs({ sourceSql: KB_SOURCE_SQL, sourceRows: KB_ROWS, platformUsers: PLATFORM_USERS, ...opts });

test("catalogue is the Knowledge default roles; audience knowledge", () => {
  assert.deepEqual(KB_ROLE_CATALOGUE, ["admin", "editor", "viewer"]);
  assert.equal(KB_IMPORT.audience, "knowledge");
});

test("source SQL: username, status = 'ACTIVE', role.name via user_role — never password_hash", () => {
  assert.match(KB_SOURCE_SQL, /ua\.status = 'ACTIVE'/);
  assert.match(KB_SOURCE_SQL, /r\.name AS role_key/);
  assert.match(KB_SOURCE_SQL, /LEFT JOIN user_role/);
  assert.doesNotMatch(KB_SOURCE_SQL, /password|hash|\*/i);
});

test("dry run: matched, unmatched (with and without roles), inactive, unknown; nothing written", async () => {
  const f = fake();
  const { code, json } = await invoke(run, BASE_ARGS, f);
  assert.equal(code, 0);
  assert.deepEqual(json, {
    audience: "knowledge",
    mode: "dry-run",
    matched: [
      { username: "alice", user_id: "u-alice", roles: ["admin"] },
      { username: "dave", user_id: "u-dave", roles: ["editor", "viewer"] },
    ],
    unmatched_users: [
      { username: "bob", roles: ["viewer"] },
      { username: "erin", roles: [] },
    ],
    unknown_roles: [{ role_key: "auditor", users: ["dave"] }],
    inactive_users: ["carol"],
    applied: null,
  });
  assert.deepEqual(f.grants(), []);
});

test("--apply then re-apply: exact grants, idempotent, granted_by import:knowledge", async () => {
  const f = fake();
  const first = await invoke(run, [...BASE_ARGS, "--apply"], f);
  assert.deepEqual(first.json.applied, { inserted: 3, already_present: 0 });
  assert.deepEqual(f.grants(), ["u-alice:admin", "u-dave:editor", "u-dave:viewer"]);
  assert.ok([...f.appRoles.values()].every((r) => r.audience === "knowledge" && r.granted_by === "import:knowledge"));
  const second = await invoke(run, [...BASE_ARGS, "--apply"], f);
  assert.deepEqual(second.json.applied, { inserted: 0, already_present: 3 });
  assert.deepEqual(f.grants(), ["u-alice:admin", "u-dave:editor", "u-dave:viewer"]);
});

test("parseArgs: env-var names only, defaults, unknown flags", () => {
  assert.deepEqual(parseArgs(["--source-url", "KB_DATABASE_URL"]), {
    sourceEnv: "KB_DATABASE_URL",
    platformEnv: "DATABASE_URL",
    apply: false,
  });
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(["--source-url", "postgres://u@h/db"]), UsageError);
  assert.throws(() => parseArgs(["--source-url", "A_URL", "--platform-url", "A_URL"]), UsageError);
  assert.throws(() => parseArgs(["--source-url", "A_URL", "--audience", "dopams"]), UsageError);
});

test("reconcile is pure: exact username match only; grantRows lists matched known roles", () => {
  const report = reconcile({
    audience: "knowledge",
    catalogue: KB_ROLE_CATALOGUE,
    sourceRows: [
      { username: "Alice", is_active: true, role_key: "admin" },
      { username: "alice", is_active: true, role_key: "viewer" },
    ],
    platformUsers: [{ user_id: "u-alice", username: "alice" }],
  });
  assert.deepEqual(report.matched, [{ username: "alice", user_id: "u-alice", roles: ["viewer"] }]);
  assert.deepEqual(report.unmatched_users, [{ username: "Alice", roles: ["admin"] }]);
  assert.deepEqual(grantRows(report), [{ user_id: "u-alice", role_key: "viewer" }]);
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
