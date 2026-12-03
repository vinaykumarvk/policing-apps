import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// TS-FR009-INT-02 (AC-009-5, THR-FR009-EXACTLY-ONCE): procedure R-1 kill-and-restart (lld/FR-009-tests.md).
// Same throwaway infrastructure as the main suite (src/test-global-setup.ts); timeout 600 s.
export default defineConfig({
  resolve: { alias: { "@puda/api-integrations": resolve(__dirname, "../../packages/api-integrations/src/index.ts") } },
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    include: ["src/__tests__/resilience/**/*.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", AUTH_DIRECT_LOGIN: "false", DATABASE_SSL: "false" },
  },
});
