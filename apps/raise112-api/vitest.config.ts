import { defineConfig } from "vitest/config";

// Needs a migrated database in RAISE112_DATABASE_URL (npm run test:db starts one). The suites fail, never skip, without it.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", DATABASE_SSL: "false", RATE_LIMIT_MAX: "10000", RATE_LIMIT_MUTATION_MAX: "10000" },
  },
});
