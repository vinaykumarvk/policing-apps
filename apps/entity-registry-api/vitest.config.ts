import { defineConfig } from "vitest/config";

// entity-registry suite (ADR-006 P5-03). Runs against a migrated entity_registry database (ENTITY_DATABASE_URL) and a
// real Kafka broker (KAFKA_BROKERS) — both provided by docs/spec/pipeline-adr006-p5/checks/testdb.sh entity-registry and
// the P5-03 oracle. The suites FAIL, never skip, without them.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    env: { NODE_ENV: "test", DATABASE_SSL: "false" },
  },
});
