// Served under /raise112/ behind the same-origin edge; /api/raise112/ is raise112-api's /api/. The dev proxy does the same.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.VITE_RAISE112_API_PROXY_TARGET ?? "http://localhost:8092";
const platformApi = process.env.VITE_PLATFORM_API_PROXY_TARGET ?? "http://localhost:8080";

export default defineConfig({
  base: "/raise112/",
  plugins: [react()],
  server: {
    port: 5182,
    proxy: {
      "/api/raise112": { target: api, changeOrigin: true, rewrite: (p) => p.replace(/^\/api\/raise112(?=\/|$)/, "/api") },
      "/domains": { target: platformApi, changeOrigin: true },
      "/api/v1/platform": { target: platformApi, changeOrigin: true },
    },
  },
});
