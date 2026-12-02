// FR-008 hierarchy scope + backfill for social-media-api (TS-FR008-INT-02; `npm run test:social-media -- scope`).
// Shared suite: packages/api-core/src/__tests__/fr008-scope-suite.ts (TC-056..059, 061, 063, 064, 065; AT-FR008-09/12).
import { runFr008ScopeSuite } from "../../../../packages/api-core/src/__tests__/fr008-scope-suite";
import { buildApp } from "../app";
import { pool, query } from "../db";
import { DB_READY } from "../test-db-ready";
import { getAuthToken } from "../test-helpers";

runFr008ScopeSuite({
  appId: "social-media",
  buildApp: (logger) => buildApp(logger),
  query,
  pool,
  dbReady: DB_READY,
  getAuthToken,
  unitKey: "unit_id",
  entity: {
    listUrl: "/api/v1/alerts?limit=200",
    listKey: "alerts",
    idField: "alert_id",
    singleUrl: (id) => `/api/v1/alerts/${id}`,
    notFoundCode: "ALERT_NOT_FOUND",
    insert: async (unitId, title) =>
      (await query(`INSERT INTO sm_alert (alert_type, title, unit_id) VALUES ('FR008_SCOPE_TEST', $1, $2::uuid) RETURNING alert_id`, [title, unitId]))
        .rows[0].alert_id,
    table: "sm_alert",
    idColumn: "alert_id",
    deleteSql: "DELETE FROM sm_alert WHERE alert_id = ANY($1::uuid[])",
  },
});
