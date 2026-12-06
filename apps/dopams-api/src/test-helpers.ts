import { createTestHelpers } from "@puda/api-core";
import { buildApp } from "./app";

const helpers = createTestHelpers({
  buildApp,
  dbUrlEnvVar: "DOPAMS_DATABASE_URL",
  defaultDbUrl: "postgres://puda:puda@localhost:5432/dopams",
  cookieName: "dopams_auth", // PPB-003 (AM-PPB003): the session travels only in the cookie
});

export const buildTestApp = helpers.buildTestApp;
export const getAuthToken = helpers.getAuthToken;
export const authInject = helpers.authInject;
export const isDatabaseReady = helpers.isDatabaseReady;
