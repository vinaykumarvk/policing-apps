import { defineConfig } from "vitest/config";

// TH-DB-READY copy: the global setup builds throwaway domain databases once and provide()s their state.
// DB-level cases (TS-FR012-DB-01 subset, FR-015 TC-070..078) read inject("gateDb") — see src/test-global-setup.ts.
export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    globals: true,
    include: ["src/**/*.test.ts"],
    testTimeout: 60000,
    hookTimeout: 120000,
    sequence: { concurrent: false },
    fileParallelism: false,
  },
});
