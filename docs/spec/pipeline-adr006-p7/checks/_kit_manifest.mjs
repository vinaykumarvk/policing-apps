#!/usr/bin/env node
// Oracle-owned: the kit manifest (JSON is YAML) for read-side-api under the P6 conformance kit, with the telemetry
// environment passed through (CF-TRACE: the kit injects OTEL_EXPORTER_OTLP_ENDPOINT pointing at its OTLP receiver).
//   node _kit_manifest.mjs <out> <db url as the container sees it> <db url as the kit sees it> <pg container> <scan dir> <image>
import { writeFileSync } from "node:fs";

const [out, svcUrl, kitUrl, pg, scan, image] = process.argv.slice(2);
const CASES = [
  { name: "station", roles: ["viewer"], nodes: ["ap.d01.s011"], expect_ids: [] },
  { name: "district", roles: ["viewer"], nodes: ["ap.d01"], expect_ids: [] },
  { name: "state", roles: ["viewer"], nodes: ["ap"], expect_ids: [] },
  { name: "other", roles: ["viewer"], nodes: ["ap.d09"], expect_ids: [] },
];
const m = {
  kit_manifest: 1, service: "read-models", audience: "read-models", tenant: "ap", kit_host: "kit",
  base_url: "http://127.0.0.1:${KIT_SERVICE_PORT}",
  start: {
    command: `docker run -d --rm --name p7-readside-\${KIT_RUN_ID} --add-host=kit:host-gateway -p 127.0.0.1:\${KIT_SERVICE_PORT}:8080 -e PORT=8080 -e NODE_ENV=test -e DATABASE_SSL=false -e READSIDE_DATABASE_URL -e PLATFORM_TOKEN_JWKS_URL -e OTEL_EXPORTER_OTLP_ENDPOINT -e OTEL_SERVICE_NAME=read-side-api -e PLATFORM_LOGIN_URL=https://platform.oracle.invalid -e ALLOWED_ORIGINS=https://platform.oracle.invalid ${image}`,
    stop_command: "docker rm -f p7-readside-${KIT_RUN_ID}",
    env: { READSIDE_DATABASE_URL: svcUrl }, timeout_seconds: 120,
  },
  teardown: { command: "docker rm -f p7-readside-${KIT_RUN_ID} >/dev/null 2>&1 || true" },
  database: { url_env: "READSIDE_DATABASE_URL", url: kitUrl, stop_command: `docker stop -t 1 ${pg}`, start_command: `docker start ${pg}` },
  token: { roles: ["viewer"], nodes: ["ap"] },
  probe: { method: "GET", path: "/api/v1/search?q=FIR" },
  scope: { request: { method: "GET", path: "/api/v1/search?q=FIR" }, ids: "results[].id", cases: CASES },
  audit: { action: { method: "GET", path: "/api/v1/search?q=FIR", roles: ["viewer"], nodes: ["ap"] },
    denied: { method: "GET", path: "/api/v1/case360/none", roles: [], nodes: ["ap"] } },
  events: { topics: ["audit.event.v1"], wait_seconds: 5 },
  static_scan: { root: scan },
};
writeFileSync(out, JSON.stringify(m, null, 2));
