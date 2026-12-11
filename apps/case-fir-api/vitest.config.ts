import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// case-fir suite (ADR-006 P4-02). Runs against a migrated case_fir database (CCTNS_DATABASE_URL, a superuser login on a
// throwaway server: the simulator tests create their own cctns_sim database next to it) and a real Kafka broker
// (KAFKA_BROKERS) — both provided by docs/spec/pipeline-adr006-p4/checks/testdb.sh case-fir and the P4-02 oracle. The
// suites FAIL, never skip, without them. @puda/api-integrations is resolved to its source so the poller under test is
// always the current code.
export default defineConfig({
  resolve: {
    alias: {
      "@puda/api-integrations": resolve(__dirname, "../../packages/api-integrations/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", DATABASE_SSL: "false" },
  },
});
