// ADR-006 Phase 1, P1-02 import CLI tests (docs/spec/adr006-p1/phased-plan.yaml P1-02 generated_tests): import from
// two seeded source databases — matched, unmatched and inactive users, unknown role keys reported, --apply twice yields
// identical rows — plus the CLI contract (env-var name only, no connection string printed, dry run by default).
// No live database: run() takes an injected connect(); the fakes below answer the CLI's exported SQL statements.
// Run: node --test scripts/__tests__/adr006-p1-import-domain-roles.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INSERT_SQL,
  PLATFORM_USERS_SQL,
  ROLE_CATALOGUE,
  SOURCE_SQL,
  grantRows,
  parseArgs,
  reconcile,
  redact,
  run,
  UsageError,
} from "../adr006-p1/import-domain-roles.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "scripts/adr006-p1/import-domain-roles.mjs");

// ---------------------------------------------------------------- fixtures: two domain DBs + the platform DB
// Source rows exactly as SOURCE_SQL returns them: one row per user_role (null role_key for a user without roles).
const DOPAMS_ROWS = [
  { username: "io.ravi", is_active: true, role_key: "INVESTIGATING_OFFICER" },
  { username: "io.ravi", is_active: true, role_key: "ZONAL_OFFICER" },
  { username: "sup.meena", is_active: true, role_key: "SUPERVISORY_OFFICER" },
  { username: "sup.meena", is_active: true, role_key: "LEGACY_DESK" }, // not in the dopams catalogue
  { username: "ghost.user", is_active: true, role_key: "DISTRICT_OPERATOR" }, // no platform user
  { username: "retired.officer", is_active: false, role_key: "ADMINISTRATOR" }, // inactive, matched name
  { username: "no.roles", is_active: true, role_key: null },
  { username: "IO.RAVI", is_active: true, role_key: "ADMINISTRATOR" }, // case differs: exact match only
];
const FORENSIC_ROWS = [
  { username: "io.ravi", is_active: true, role_key: "FORENSIC_ANALYST" },
  { username: "lab.chief", is_active: true, role_key: "SUPERVISOR" },
  { username: "lab.chief", is_active: true, role_key: "CASE_MANAGER" },
  { username: "lab.temp", is_active: false, role_key: "FORENSIC_ANALYST" },
  { username: "vendor.x", is_active: true, role_key: "VENDOR_ROOT" },
];
const PLATFORM_USERS = [
  { user_id: "user-ravi", username: "io.ravi" },
  { user_id: "user-meena", username: "sup.meena" },
  { user_id: "user-retired", username: "retired.officer" },
  { user_id: "user-noroles", username: "no.roles" },
  { user_id: "user-lab", username: "lab.chief" },
  { user_id: "user-lab-temp", username: "lab.temp" },
  { user_id: "user-unrelated", username: "someone.else" },
];

const ENV = {
  DOPAMS_DATABASE_URL: "fake://dopams-db",
  FORENSIC_DATABASE_URL: "fake://forensic-db",
  DATABASE_URL: "fake://platform-db",
};

/** In-memory stand-in for the three databases; records every statement it receives. */
function fakeDbs() {
  const appRoles = new Map(); // key user|aud|role → row
  const log = [];
  const sources = { "fake://dopams-db": DOPAMS_ROWS, "fake://forensic-db": FORENSIC_ROWS };
  const ended = [];
  const connect = async (url) => {
    if (!(url in sources) && url !== ENV.DATABASE_URL) throw new Error(`no fake for ${url}`);
    return {
      end: async () => {
        ended.push(url);
      },
      query: async (sql, params) => {
        log.push({ url, sql, params });
        if (url in sources) {
          assert.equal(sql, SOURCE_SQL, "source DB only ever receives SOURCE_SQL");
          return { rows: structuredClone(sources[url]), rowCount: sources[url].length };
        }
        if (sql === PLATFORM_USERS_SQL) {
          const rows = PLATFORM_USERS.filter((u) => params[0].includes(u.username));
          return { rows, rowCount: rows.length };
        }
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
        if (sql === INSERT_SQL) {
          const [audience, grantedBy, ids, keys] = params;
          let inserted = 0;
          ids.forEach((userId, i) => {
            assert.ok(PLATFORM_USERS.some((u) => u.user_id === userId), "FK: platform user exists");
            const key = `${userId}|${audience}|${keys[i]}`;
            if (!appRoles.has(key)) {
              appRoles.set(key, { user_id: userId, audience, role_key: keys[i], granted_by: grantedBy });
              inserted++;
            }
          });
          return { rows: [], rowCount: inserted };
        }
        throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
      },
    };
  };
  const snapshot = () => [...appRoles.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { connect, log, snapshot, ended };
}

async function invoke(argv, fake = fakeDbs(), env = ENV) {
  let out = "";
  let err = "";
  const code = await run(argv, { env, connect: fake.connect, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err, json: out ? JSON.parse(out) : null, fake };
}

// ---------------------------------------------------------------- reconciliation (dry run)
test("dry run (default) on dopams: matched, unmatched, inactive and unknown roles; no writes", async () => {
  const { code, json, fake, err } = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL"]);
  assert.equal(code, 0, err);
  assert.equal(json.audience, "dopams");
  assert.equal(json.mode, "dry-run");
  assert.equal(json.applied, null);
  assert.deepEqual(json.matched, [
    { username: "io.ravi", user_id: "user-ravi", roles: ["INVESTIGATING_OFFICER", "ZONAL_OFFICER"] },
    { username: "no.roles", user_id: "user-noroles", roles: [] },
    { username: "sup.meena", user_id: "user-meena", roles: ["SUPERVISORY_OFFICER"] },
  ]);
  assert.deepEqual(json.unmatched_users, [
    { username: "IO.RAVI", roles: ["ADMINISTRATOR"] },
    { username: "ghost.user", roles: ["DISTRICT_OPERATOR"] },
  ]);
  assert.deepEqual(json.unknown_roles, [{ role_key: "LEGACY_DESK", users: ["sup.meena"] }]);
  assert.deepEqual(json.inactive_users, ["retired.officer"]);
  // read-only: no transaction, no insert
  assert.ok(fake.log.every((q) => q.sql === SOURCE_SQL || q.sql === PLATFORM_USERS_SQL), "dry run issues only SELECTs");
  assert.deepEqual(fake.snapshot(), []);
  assert.deepEqual(fake.ended.sort(), ["fake://dopams-db", "fake://platform-db"]);
});

test("second source DB (forensic): its own catalogue, inactive skipped, unknown VENDOR_ROOT reported", async () => {
  const { code, json } = await invoke(["--audience", "forensic", "--source-url", "FORENSIC_DATABASE_URL"]);
  assert.equal(code, 0);
  assert.deepEqual(json.matched, [
    { username: "io.ravi", user_id: "user-ravi", roles: ["FORENSIC_ANALYST"] },
    { username: "lab.chief", user_id: "user-lab", roles: ["CASE_MANAGER", "SUPERVISOR"] },
  ]);
  assert.deepEqual(json.unmatched_users, [{ username: "vendor.x", roles: ["VENDOR_ROOT"] }]);
  assert.deepEqual(json.unknown_roles, [{ role_key: "VENDOR_ROOT", users: ["vendor.x"] }]);
  assert.deepEqual(json.inactive_users, ["lab.temp"]);
});

// ---------------------------------------------------------------- --apply
test("--apply inserts the matched known roles; a second --apply yields identical rows", async () => {
  const fake = fakeDbs();
  const first = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL", "--apply"], fake);
  assert.equal(first.code, 0, first.err);
  assert.equal(first.json.mode, "apply");
  assert.deepEqual(first.json.applied, { inserted: 3, already_present: 0 });
  const afterFirst = fake.snapshot();
  assert.deepEqual(afterFirst, [
    { user_id: "user-meena", audience: "dopams", role_key: "SUPERVISORY_OFFICER", granted_by: "import:dopams" },
    { user_id: "user-ravi", audience: "dopams", role_key: "INVESTIGATING_OFFICER", granted_by: "import:dopams" },
    { user_id: "user-ravi", audience: "dopams", role_key: "ZONAL_OFFICER", granted_by: "import:dopams" },
  ]);
  // never imported: unknown role, unmatched user, inactive user
  assert.ok(!afterFirst.some((r) => r.role_key === "LEGACY_DESK" || r.user_id === "user-retired"));

  const second = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL", "--apply"], fake);
  assert.equal(second.code, 0);
  assert.deepEqual(second.json.applied, { inserted: 0, already_present: 3 });
  assert.deepEqual(fake.snapshot(), afterFirst);
  assert.deepEqual(second.json.matched, first.json.matched);

  // the insert ran inside a transaction
  const sqls = fake.log.filter((q) => q.url === ENV.DATABASE_URL).map((q) => q.sql);
  assert.deepEqual(sqls.slice(0, 4), [PLATFORM_USERS_SQL, "BEGIN", INSERT_SQL, "COMMIT"]);
});

test("--apply for two audiences keeps rows apart (same user, different audience)", async () => {
  const fake = fakeDbs();
  await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL", "--apply"], fake);
  await invoke(["--audience", "forensic", "--source-url", "FORENSIC_DATABASE_URL", "--apply"], fake);
  const ravi = fake.snapshot().filter((r) => r.user_id === "user-ravi").map((r) => `${r.audience}/${r.role_key}`);
  assert.deepEqual(ravi.sort(), ["dopams/INVESTIGATING_OFFICER", "dopams/ZONAL_OFFICER", "forensic/FORENSIC_ANALYST"]);
});

test("an insert failure rolls back and exits 1", async () => {
  const fake = fakeDbs();
  const failing = async (url) => {
    const c = await fake.connect(url);
    return {
      ...c,
      query: async (sql, params) => {
        if (sql === INSERT_SQL) {
          throw Object.assign(new Error("insert or update violates foreign key constraint"), { code: "23503" });
        }
        return c.query(sql, params);
      },
    };
  };
  const r = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL", "--apply"], { ...fake, connect: failing });
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /database error \(23503\)/);
  assert.ok(fake.log.some((q) => q.sql === "ROLLBACK"));
});

// ---------------------------------------------------------------- connection-string hygiene
test("output never contains a connection string, and error messages are redacted", async () => {
  const ok = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL"]);
  for (const v of Object.values(ENV)) {
    assert.ok(!ok.out.includes(v) && !ok.err.includes(v));
  }
  const boom = async () => {
    throw new Error("connect failed for fake://user:secret@db-host:5432/dopams");
  };
  const r = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL"], { ...fakeDbs(), connect: boom });
  assert.equal(r.code, 1);
  assert.ok(!r.err.includes("secret") && !r.err.includes("db-host"), r.err);
  assert.match(r.err, /<redacted-url>/);
  assert.equal(redact("x postgresql://u:p@h/d y"), "x <redacted-url> y");
});

test("--source-url refuses a literal URL (env var name only) without echoing it", async () => {
  const literal = "postgres://admin:hunter2@10.0.0.5/dopams";
  const r = await invoke(["--audience", "dopams", "--source-url", literal]);
  assert.equal(r.code, 2);
  assert.ok(!r.err.includes("hunter2") && !r.err.includes("10.0.0.5"), r.err);
  assert.match(r.err, /NAME of an environment variable/);
  const p = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL", "--platform-url", literal]);
  assert.equal(p.code, 2);
  assert.ok(!p.err.includes("hunter2"));
});

test("unset env var → exit 2 naming only the variable; same database refused", async () => {
  const r = await invoke(["--audience", "dopams", "--source-url", "SM_DATABASE_URL"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /SM_DATABASE_URL is not set/);
  const same = await invoke(["--audience", "dopams", "--source-url", "DOPAMS_DATABASE_URL"], fakeDbs(), {
    ...ENV,
    DOPAMS_DATABASE_URL: ENV.DATABASE_URL,
  });
  assert.equal(same.code, 2);
  assert.match(same.err, /same database/);
  assert.ok(!same.err.includes(ENV.DATABASE_URL));
});

// ---------------------------------------------------------------- argument parsing
test("parseArgs: defaults, required flags, audience ids", () => {
  assert.deepEqual(parseArgs(["--audience", "social-media", "--source-url", "SM_DATABASE_URL"]), {
    audience: "social-media",
    sourceEnv: "SM_DATABASE_URL",
    platformEnv: "DATABASE_URL",
    apply: false,
  });
  assert.equal(parseArgs(["--apply", "--audience", "dopams", "--source-url", "X_URL"]).apply, true);
  assert.throws(() => parseArgs(["--source-url", "X_URL"]), UsageError);
  assert.throws(() => parseArgs(["--audience", "dopams"]), /--source-url/);
  assert.throws(() => parseArgs(["--audience", "social_media", "--source-url", "X_URL"]), /must be one of/);
  for (const aud of ["kavach", "iqw", "knowledge"]) {
    assert.throws(() => parseArgs(["--audience", aud, "--source-url", "X_URL"]), /no domain user_role source/);
  }
  assert.throws(() => parseArgs(["--audience", "dopams", "--source-url"]), /needs a value/);
  assert.throws(() => parseArgs(["--audience", "dopams", "--source-url", "X_URL", "--bogus"]), /unknown argument/);
  assert.throws(() => parseArgs(["--audience", "dopams", "--source-url", "DATABASE_URL"]), /different variables/);
  assert.throws(() => parseArgs(["--audience", "dopams", "--source-url", "lower_case"]), /NAME of an environment variable/);
});

test("reconcile is pure and grantRows lists only matched known roles", () => {
  const report = reconcile({ audience: "dopams", sourceRows: DOPAMS_ROWS, platformUsers: PLATFORM_USERS });
  assert.deepEqual(grantRows(report), [
    { user_id: "user-ravi", role_key: "INVESTIGATING_OFFICER" },
    { user_id: "user-ravi", role_key: "ZONAL_OFFICER" },
    { user_id: "user-meena", role_key: "SUPERVISORY_OFFICER" },
  ]);
  assert.deepEqual(reconcile({ audience: "dopams", sourceRows: DOPAMS_ROWS, platformUsers: PLATFORM_USERS }), report);
  for (const keys of Object.values(ROLE_CATALOGUE)) assert.ok(keys.length > 0);
});

// ---------------------------------------------------------------- real process
test("CLI process: usage error exits 2 and prints nothing on stdout", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--audience", "dopams", "--source-url", "postgres://u:pw@h/db"], {
    cwd: REPO,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.ok(!r.stderr.includes("pw@h"));
});

test("CLI process: missing env var exits 2 without connecting", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--audience", "forensic", "--source-url", "FORENSIC_DATABASE_URL"], {
    cwd: REPO,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /FORENSIC_DATABASE_URL is not set/);
});
