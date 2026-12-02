import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // FR-016: components render through react-i18next; initialise the platform-web instance (en) first.
    setupFiles: ["src/__tests__/setup-i18n.ts"],
    testTimeout: 10000,
  },
});
