import { defineConfig } from "vitest/config";

// TH-DB-READY (testing-contract): globalSetup starts a FRESH throwaway kavach-db:dev container and builds the kavach
// database the CAV-B05 way (bootstrap.sql as superuser, migrate as kavach_migrator). DB tests FAIL, never skip, when
// DB_READY is false.
export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    globals: true,
    include: ["src/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 120000,
    fileParallelism: false,
    env: { NODE_ENV: "test", AUTH_DIRECT_LOGIN: "false", DATABASE_SSL: "false" },
  },
});
