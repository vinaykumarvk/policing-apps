import { defineConfig } from "vitest/config";

// TS-FR003-CONTRACT-01: CCTNS_SIM_BASE_URL=http://localhost:8090/cctns/v1 npm --workspace apps/cctns-simulator run test:contract
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/contract/**/*.test.ts"],
    globalSetup: ["./test/contract/global-setup.ts"],
    testTimeout: 30000,
    fileParallelism: false,
  },
});
