import { defineConfig } from "vitest/config";

// TH-DB-READY (LLD FR-008-tests Setup): globalSetup provisions a fresh local kavach-db:pg15 container once per run and
// provides DB_READY + a migrated template database; DB tests (hierarchy, postings, registry-sync) FAIL — never skip —
// when it is not ready. The other suites do not touch it.
export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts"],
    globalSetup: ["./src/test-global-setup.ts"],
    testTimeout: 15000,
    hookTimeout: 180000,
    sequence: { concurrent: false },
  },
});
