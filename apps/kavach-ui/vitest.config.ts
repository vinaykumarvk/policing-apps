import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// FR-016-tests "Unit tests": node environment with stubbed window/document (no jsdom in the dependency register);
// the interactive shell runs in a real browser (e2e/playwright.kavach.config.ts).
const eligibility = decodeURIComponent(new URL("../../packages/ai-signoff/src/eligibility.ts", import.meta.url).pathname);

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@puda/ai-signoff/eligibility": eligibility } },
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    testTimeout: 10000,
  },
});
