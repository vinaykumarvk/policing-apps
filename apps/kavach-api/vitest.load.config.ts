import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// TS-NFR-PERF-02 (NFR-3, LLD FR-011 §13, TC-055): `npm --workspace apps/kavach-api run test:load -- dashboards`.
// autocannon at 100 connections under LOAD-PROFILE (nfr-thresholds.yaml: 5 min warm-up + 15 min measured window,
// ≥ 1000 requests per measured endpoint) on synthetic 100k FIRs in the throwaway test container; the thresholds
// (p95 ≤ 2000 ms, error rate ≤ 1 %) are asserted inside the test, so the exit code is the verdict.
export default defineConfig({
  resolve: {
    alias: {
      "@puda/api-integrations": resolve(__dirname, "../../packages/api-integrations/src/index.ts"),
      "@puda/ai-signoff": resolve(__dirname, "../../packages/ai-signoff/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    include: ["src/__tests__/load/**/*.test.ts"],
    testTimeout: 3_000_000,
    hookTimeout: 900_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", AUTH_DIRECT_LOGIN: "false", DATABASE_SSL: "false" },
  },
});
