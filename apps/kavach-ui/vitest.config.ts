import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// FR-016-tests "Unit tests": node environment with stubbed window/document (no jsdom in the dependency register);
// the interactive shell runs in a real browser (e2e/playwright.kavach.config.ts).
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    testTimeout: 10000,
  },
});
