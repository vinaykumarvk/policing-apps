import path from "path";
import { fileURLToPath } from "url";
import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || "http://localhost:3011";
const platformApiProxyTarget = process.env.VITE_PLATFORM_API_PROXY_TARGET || "http://localhost:8080";

// ADR-006 D-P2-5: in the cloud the edge (platform-web) serves this UI at /dopams/ and forwards /api/dopams/* to the
// API's /api/*. The dev/preview server replicates that on its own origin, so the HttpOnly SameSite=Strict
// pp_at_dopams cookie stays first-party: /api/dopams -> VITE_API_PROXY_TARGET with the prefix rewritten to /api, and
// the platform's own /api/v1/platform -> VITE_PLATFORM_API_PROXY_TARGET.
const proxy: Record<string, ProxyOptions> = {
  "/api/dopams": {
    target: apiProxyTarget,
    changeOrigin: true,
    xfwd: true,
    rewrite: (p) => p.replace(/^\/api\/dopams(?=\/|$)/, "/api"),
  },
  "/api/v1/platform": { target: platformApiProxyTarget, changeOrigin: true, xfwd: true },
};

export default defineConfig({
  base: "/dopams/",
  plugins: [react()],
  resolve: {
    alias: {
      "@puda/shared": path.resolve(__dirname, "../../packages/shared/src"),
    },
  },
  server: { port: 5175, proxy },
  preview: { proxy },
});
