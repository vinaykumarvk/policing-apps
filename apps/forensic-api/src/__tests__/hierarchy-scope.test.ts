// FR-008 hierarchy scope + backfill for forensic-api (TS-FR008-INT-02; `npm run test:forensic -- scope`).
// Shared suite: packages/api-core/src/__tests__/fr008-scope-suite.ts (TC-056..059, 061, 063, 064, 065; AT-FR008-09/12).
import { runFr008ScopeSuite } from "../../../../packages/api-core/src/__tests__/fr008-scope-suite";
import { buildApp } from "../app";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { getAuthToken } from "../test-helpers";

runFr008ScopeSuite({
  appId: "forensic",
  buildApp: (logger) => buildApp(logger),
  query,
  pool,
  dbReady: DB_READY,
  getAuthToken,
  unitKey: "code",
  entity: {
    listUrl: "/api/v1/cases?limit=200",
    listKey: "cases",
    idField: "case_id",
    singleUrl: (id) => `/api/v1/cases/${id}`,
    notFoundCode: "CASE_NOT_FOUND",
    insert: async (unitId, title) =>
      (
        await query(`INSERT INTO forensic_case (title, case_number, unit_id) VALUES ($1, $2, $3::uuid) RETURNING case_id`, [
          title,
          `FR008-${Math.random().toString(36).slice(2, 12)}`,
          unitId,
        ])
      ).rows[0].case_id,
    table: "forensic_case",
    idColumn: "case_id",
    deleteSql: "DELETE FROM forensic_case WHERE case_id = ANY($1::uuid[])",
  },
});
