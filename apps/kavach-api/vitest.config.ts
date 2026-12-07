import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// TH-DB-READY (testing-contract): globalSetup starts a FRESH throwaway kavach-db:pg15 container and builds the kavach
// database the CAV-B05 way (bootstrap.sql as superuser, migrate as kavach_migrator). DB tests FAIL, never skip, when
// DB_READY is false. FR-009: the setup also provides Kafka (KAFKA_BROKERS or a throwaway p10-kafka-test broker);
// @puda/api-integrations is resolved to its source so the suites always test the current connector code.
// The resilience (TS-FR009-INT-02) and performance (TS-FR009-INT-03) suites have their own configs.
export default defineConfig({
  resolve: {
    alias: {
      "@puda/api-integrations": resolve(__dirname, "../../packages/api-integrations/src/index.ts"),
      // FR-012 (P11): the suites always test the current sign-off package source, never a stale dist
      "@puda/ai-signoff": resolve(__dirname, "../../packages/ai-signoff/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    globals: true,
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["src/__tests__/resilience/**", "src/__tests__/perf/**", "src/__tests__/load/**", "**/node_modules/**"],
    testTimeout: 30000,
    hookTimeout: 120000,
    fileParallelism: false,
    env: { NODE_ENV: "test", AUTH_DIRECT_LOGIN: "false", DATABASE_SSL: "false" },
  },
});
