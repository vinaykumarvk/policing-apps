// The screens in front of the checks' own service.
import path from "node:path";
import { createRequire } from "node:module";
const root = path.resolve(import.meta.dirname, "../../../raise112-ui");
const plugin = await import(createRequire(`${root}/package.json`).resolve("@vitejs/plugin-react"));
const react = plugin.default?.default ?? plugin.default;
export default {
  root, base: "/raise112/", cacheDir: process.env.CHECK_CACHE, plugins: [react()],
  server: { proxy: { "/api/raise112": { target: process.env.CHECK_API, rewrite: (p: string) => p.replace("/api/raise112", "/api") } } },
};
