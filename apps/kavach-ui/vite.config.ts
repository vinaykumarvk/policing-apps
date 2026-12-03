// kavach-ui is served under /kavach/ behind the same-origin proxy (LLD FR-007 §3.3: /kavach/ → kavach-ui,
// /kavach/api/ → kavach-api, / → platform-web, /domains/ → platform-api). The UI calls its API at
// import.meta.env.BASE_URL + "api" — same origin, cookie-only session (AM-P05-M2), never a token in storage.
// Local dev replicates the proxy: /kavach/api → kavach-api (8086), /domains and /api/v1/platform → platform-api.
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
      "/kavach/api": { target: kavachApi, changeOrigin: true, rewrite: (p) => p.replace(/^\/kavach\/api/, "/api") },
      "/domains": { target: platformApi, changeOrigin: true },
      "/api/v1/platform": { target: platformApi, changeOrigin: true },
    },
  },
});
