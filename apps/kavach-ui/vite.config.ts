// kavach-ui is served under /kavach/ behind the same-origin edge (ADR-006 D-P2-1/D-P2-5: /kavach/ → kavach-ui,
// /api/kavach/ → kavach-api /api/, / → platform-web, /domains/ → platform-api). The UI calls its API at /api/kavach
// — same origin, cookie-only session (AM-P05-M2), never a token in storage.
// Local dev replicates the edge: /api/kavach → kavach-api (8086) rewritten to /api, /domains and /api/v1/platform →
// platform-api.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @puda/ai-signoff/eligibility (LLD FR-012 §9.1): the pure, import-free eligibility module is compiled from source
// (the package dist is a CommonJS server build).
const eligibility = decodeURIComponent(new URL("../../packages/ai-signoff/src/eligibility.ts", import.meta.url).pathname);

const kavachApi = process.env.VITE_KAVACH_API_PROXY_TARGET ?? "http://localhost:8086";
const platformApi = process.env.VITE_PLATFORM_API_PROXY_TARGET ?? "http://localhost:8080";

export default defineConfig({
  base: "/kavach/",
  plugins: [react()],
  resolve: { alias: { "@puda/ai-signoff/eligibility": eligibility } },
  server: {
    port: 5180,
    proxy: {
      "/api/kavach": { target: kavachApi, changeOrigin: true, rewrite: (p) => p.replace(/^\/api\/kavach(?=\/|$)/, "/api") },
      "/domains": { target: platformApi, changeOrigin: true },
      "/api/v1/platform": { target: platformApi, changeOrigin: true },
    },
  },
});
