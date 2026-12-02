// FR-015 WP-1/WP-4 for forensic-api (TS-FR015-INT-01 `-- direct-login`; FR-001 D-2 / CAV-008). AUTH_DIRECT_LOGIN is
// stubbed to "false" here; FR-001's vitest test.env keeps it "true" for every other file (AMB-27). The shared suite is
// packages/api-core/src/__tests__/fr015-direct-login-suite.ts; keys are generated per run (public JWK only exposed).
import { resolve } from "node:path";
import { runFr015DirectLoginSuite } from "../../../../packages/api-core/src/__tests__/fr015-direct-login-suite";
import { buildApp } from "../app";
import { query } from "../db";
import { DB_READY } from "../test-db-ready";

runFr015DirectLoginSuite({
  appId: "forensic",
  otherAppId: "social-media",
  buildApp,
  query,
  dbReady: DB_READY,
  cookieName: "forensic_auth",
  devJwtSecret: "forensic-dev-secret-DO-NOT-USE-IN-PRODUCTION",
  appDir: resolve(__dirname, "../.."),
  dataRoute: "/api/v1/cases",
  dbUrlEnvVar: "FORENSIC_DATABASE_URL",
});
