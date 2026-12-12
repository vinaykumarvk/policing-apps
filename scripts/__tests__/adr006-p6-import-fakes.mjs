// Shared in-memory database fakes for the ADR-006 P6-02 import script tests (adr006-p6-import-*.test.mjs).
// A source database answers only the script's own source SQL; the platform database answers PLATFORM_USERS_SQL,
// BEGIN/COMMIT/ROLLBACK and INSERT_SQL (ON CONFLICT DO NOTHING semantics). Any other statement fails the test, so a
// script that tried to create platform users or read another column would be caught.
import assert from "node:assert/strict";
import { INSERT_SQL, PLATFORM_USERS_SQL } from "../adr006-p6/import-users-core.mjs";

export const SOURCE_URL = "fake://source-db";
export const PLATFORM_URL = "fake://platform-db";
export const ENV = { SRC_DATABASE_URL: SOURCE_URL, PLATFORM_DATABASE_URL: PLATFORM_URL };
export const BASE_ARGS = ["--source-url", "SRC_DATABASE_URL", "--platform-url", "PLATFORM_DATABASE_URL"];

export function fakeDbs({ sourceSql, sourceRows, platformUsers, failInsert = false }) {
  const appRoles = new Map();
  const log = [];
  const ended = [];
  const connect = async (url) => {
    if (url !== SOURCE_URL && url !== PLATFORM_URL) throw new Error(`no fake for ${url}`);
    return {
      end: async () => void ended.push(url),
      query: async (sql, params) => {
        log.push({ url, sql, params });
        if (url === SOURCE_URL) {
          assert.equal(sql, sourceSql, "the source database only ever receives the script's source SQL");
          return { rows: structuredClone(sourceRows), rowCount: sourceRows.length };
        }
        if (sql === PLATFORM_USERS_SQL) {
          const rows = platformUsers.filter((u) => params[0].includes(u.username));
          return { rows, rowCount: rows.length };
        }
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
        if (sql === INSERT_SQL) {
          if (failInsert) throw Object.assign(new Error("insert failed at postgres://user:pw@db/platform"), { code: "23503" });
          const [audience, grantedBy, ids, keys] = params;
          let inserted = 0;
          ids.forEach((userId, i) => {
            assert.ok(platformUsers.some((u) => u.user_id === userId), "FK: platform user exists");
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
  const grants = () => [...appRoles.values()].map((r) => `${r.user_id}:${r.role_key}`).sort();
  return { connect, log, grants, ended, appRoles };
}

export async function invoke(run, argv, fake, env = ENV) {
  let out = "";
  let err = "";
  const code = await run(argv, { env, connect: fake.connect, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err, json: out ? JSON.parse(out) : null };
}
