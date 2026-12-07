import { defineConfig } from "vitest/config";

// TH-DB-READY (commit e410f62 pattern): globalSetup provisions a fresh local kavach-db:pg15 container once and
// provides DB_READY + the throwaway credentials; DB tests FAIL (never skip) when the database is not ready.
export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    include: ["src/**/*.test.ts"],
    testTimeout: 180000,
    hookTimeout: 300000,
    pool: "forks",
    env: { NODE_ENV: "test", DATABASE_SSL: "false" },
  },
});
