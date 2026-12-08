// forensic-api credential transport (ADR-006 D-P1-2): platform access tokens from pp_at_forensic or Bearer; delegation
// tokens on /api/v1/ai-outputs* keep working. Shared suite: packages/api-core/src/__tests__/ppb003-cookie-only-suite.ts.
import { runCookieOnlySuite } from "../../../../packages/api-core/src/__tests__/ppb003-cookie-only-suite";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

runCookieOnlySuite({
  appId: "forensic",
  buildApp: (logger) => buildApp(logger),
  query,
  dbReady: DB_READY,
  dataRoute: "/api/v1/cases",
  signerRoles: ["SUPERVISOR", "FORENSIC_ANALYST", "LEGAL_ADVISOR"],
});
