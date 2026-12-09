import { createTestHelpers } from "@puda/api-core";
import { buildApp } from "./app";
import { query } from "./db";

// ADR-006 P1-05: suites authenticate with platform access tokens (aud dopams) minted from a run-time test key.
const helpers = createTestHelpers({
  buildApp,
  dbUrlEnvVar: "DOPAMS_DATABASE_URL",
  defaultDbUrl: "postgres://puda:puda@localhost:5432/dopams",
  audience: "dopams",
  queryFn: query,
});

export const buildTestApp = helpers.buildTestApp;
export const getAuthToken = helpers.getAuthToken;
export const mintToken = helpers.mintToken;
export const tokenFor = helpers.tokenFor;
export const authInject = helpers.authInject;
export const isDatabaseReady = helpers.isDatabaseReady;
export const AUTH_COOKIE = helpers.cookieName;
