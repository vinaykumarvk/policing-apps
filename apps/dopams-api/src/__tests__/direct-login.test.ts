// FR-015 WP-1/WP-4 for dopams-api (TS-FR015-INT-01 `-- direct-login`; FR-001 D-2 / CAV-008). AUTH_DIRECT_LOGIN is
// stubbed to "false" here; FR-001's vitest test.env keeps it "true" for every other file (AMB-27). The shared suite is
// packages/api-core/src/__tests__/fr015-direct-login-suite.ts; keys are generated per run (public JWK only exposed).
import { resolve } from "node:path";
import { runFr015DirectLoginSuite } from "../../../../packages/api-core/src/__tests__/fr015-direct-login-suite";
import { buildApp } from "../app";
import { query } from "../db";
import { DEV_JWT_SECRET } from "../middleware/auth";
import { DB_READY } from "../test-db-ready";

runFr015DirectLoginSuite({
  appId: "dopams",
  otherAppId: "forensic",
  buildApp,
  query,
  dbReady: DB_READY,
  cookieName: "dopams_auth",
  devJwtSecret: DEV_JWT_SECRET,
  appDir: resolve(__dirname, "../.."),
  dataRoute: "/api/v1/cases",
  dbUrlEnvVar: "DOPAMS_DATABASE_URL",
});
