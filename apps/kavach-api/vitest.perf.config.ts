import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// TS-FR009-INT-03 (NFR-2): procedure P-1 event lag (lld/FR-009-tests.md). The thresholds (max <= 60 s, p95 <= 30 s,
// nfr-thresholds.yaml NFR-2) are asserted inside the test, so the exit code is the verdict. Same throwaway
// infrastructure as the main suite; timeout 900 s.
export default defineConfig({
  resolve: { alias: { "@puda/api-integrations": resolve(__dirname, "../../packages/api-integrations/src/index.ts") } },
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    include: ["src/__tests__/perf/**/*.test.ts"],
    testTimeout: 900_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", AUTH_DIRECT_LOGIN: "false", DATABASE_SSL: "false" },
  },
});
