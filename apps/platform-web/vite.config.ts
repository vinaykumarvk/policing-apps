import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  // D-P7-3: the shell imports newTraceparent from the shared package's source.
  resolve: {
    alias: {
      "@puda/shared": path.resolve(__dirname, "../../packages/shared/src"),
    },
  },
  server: {
    port: 5176,
    proxy: {
      "/api/v1/platform": {
        target: process.env.VITE_PLATFORM_API_PROXY_TARGET ?? "http://localhost:8080",
        changeOrigin: true,
      },
      // App-launch handoff: /domains/<app> is served by platform-api (the gateway),
      // which validates the session + entitlement and 302-redirects to the target UI.
      // Local dev replicates nginx.platform.conf's /domains/* routing.
      "/domains": {
        target: process.env.VITE_PLATFORM_API_PROXY_TARGET ?? "http://localhost:8080",
        changeOrigin: true,
      },
    },
  },
});
