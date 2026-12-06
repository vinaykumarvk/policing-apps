// PPB-003 (AM-PPB003) for dopams-api: sessions are cookie-only on every domain route; delegation tokens on
// /api/v1/ai-outputs* keep working. Shared suite: packages/api-core/src/__tests__/ppb003-cookie-only-suite.ts.
import { runCookieOnlySuite } from "../../../../packages/api-core/src/__tests__/ppb003-cookie-only-suite";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

runCookieOnlySuite({
  appId: "dopams",
  cookieName: "dopams_auth",
  buildApp: (logger) => buildApp(logger),
  query,
  dbReady: DB_READY,
  dataRoute: "/api/v1/cases",
  signerRoles: ["SUPERVISORY_OFFICER"],
});
