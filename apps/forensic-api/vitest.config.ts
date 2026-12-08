import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test-global-setup.ts"],
    globals: true,
    include: ["src/**/*.test.ts"],
    testTimeout: 15000,
    sequence: { concurrent: false },
    // ADR-006 P1-05: suites authenticate with platform access tokens; the setup file installs the run-time test key.
    setupFiles: ["./src/test-setup.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
