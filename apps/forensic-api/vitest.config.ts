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
    // CAV-008 (LLD FR-001 D-2): the suites authenticate through direct login; inert until FR-015 adds the flag.
    env: { AUTH_DIRECT_LOGIN: "true" },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
