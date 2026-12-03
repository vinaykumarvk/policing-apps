import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || "http://localhost:3004";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@puda/shared": path.resolve(__dirname, "../../packages/shared/src"),
    },
  },
  // AM-P05-M2 (P12): same-origin /api proxy — the browser only ever talks to the UI origin, so the API's HttpOnly
  // SameSite=Strict session cookie is first-party. VITE_API_PROXY_TARGET points at the app's API (default: local dev port).
  server: {
    port: 5177,
    proxy: { "/api": { target: apiProxyTarget, changeOrigin: true, xfwd: true } },
  },
  preview: {
    proxy: { "/api": { target: apiProxyTarget, changeOrigin: true, xfwd: true } },
  },
});
