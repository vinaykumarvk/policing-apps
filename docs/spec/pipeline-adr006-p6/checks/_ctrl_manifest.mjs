#!/usr/bin/env node
// Oracle-owned: writes the manifest (JSON is YAML) for one control run (checks/kit-contract.md §2).
//   node _ctrl_manifest.mjs <out> <variant|none> <protobuf|json> <db url> <pg container> <scan dir> <control.mjs path>
//   node _ctrl_manifest.mjs --read-side <out> <db url as the container sees it> <db url as the kit sees it> <pg container> <scan dir> <image>
import { writeFileSync } from "node:fs";

const CASES = [
  { name: "station", roles: ["viewer"], nodes: ["ap.d01.s011"], expect_ids: ["i-station"] },
  { name: "district", roles: ["viewer"], nodes: ["ap.d01"], expect_ids: ["i-district", "i-station", "i-station2"] },
  { name: "state", roles: ["viewer"], nodes: ["ap"], expect_ids: ["i-state", "i-district", "i-station", "i-station2", "i-prefix", "i-other"] },
  { name: "other", roles: ["viewer"], nodes: ["ap.d09"], expect_ids: [] },
];
const a = process.argv.slice(2);
if (a[0] === "--read-side") {
  const [, out, svcUrl, kitUrl, pg, scan, image] = a;
  const m = {
    kit_manifest: 1, service: "read-models", audience: "read-models", tenant: "ap", kit_host: "kit",
    base_url: "http://127.0.0.1:${KIT_SERVICE_PORT}",
    start: {
      command: `docker run -d --rm --name p6-readside-\${KIT_RUN_ID} --add-host=kit:host-gateway -p 127.0.0.1:\${KIT_SERVICE_PORT}:8080 -e PORT=8080 -e NODE_ENV=test -e DATABASE_SSL=false -e READSIDE_DATABASE_URL -e PLATFORM_TOKEN_JWKS_URL -e PLATFORM_LOGIN_URL=https://platform.oracle.invalid -e ALLOWED_ORIGINS=https://platform.oracle.invalid ${image}`,
      stop_command: "docker rm -f p6-readside-${KIT_RUN_ID}",
      env: { READSIDE_DATABASE_URL: svcUrl }, timeout_seconds: 120,
    },
    teardown: { command: "docker rm -f p6-readside-${KIT_RUN_ID} >/dev/null 2>&1 || true" },
    database: { url_env: "READSIDE_DATABASE_URL", url: kitUrl, stop_command: `docker stop -t 1 ${pg}`, start_command: `docker start ${pg}` },
    token: { roles: ["viewer"], nodes: ["ap"] },
    probe: { method: "GET", path: "/api/v1/search?q=FIR" },
    scope: { request: { method: "GET", path: "/api/v1/search?q=FIR" }, ids: "results[].id", cases: CASES.map((c) => ({ ...c, expect_ids: [] })) },
    audit: { action: { method: "GET", path: "/api/v1/search?q=FIR", roles: ["viewer"], nodes: ["ap"] },
      denied: { method: "GET", path: "/api/v1/case360/none", roles: [], nodes: ["ap"] } },
    events: { topics: ["audit.event.v1"], wait_seconds: 5 },
    static_scan: { root: scan },
  };
  writeFileSync(out, JSON.stringify(m, null, 2));
} else {
  const [out, variant, enc, db, pg, scan, ctrl] = a;
  const env = { PORT: "${KIT_SERVICE_PORT}", DATABASE_URL: db, VIOLATE: variant, OTLP_ENCODING: enc };
  if (variant === "CF-NO-CROSS-DB/env") env.FORENSIC_DATABASE_URL = "postgres://nobody@127.0.0.1:9/forensic";
  const m = {
    kit_manifest: 1, service: "iqw", audience: "iqw", tenant: "ap", kit_host: "127.0.0.1",
    base_url: "http://127.0.0.1:${KIT_SERVICE_PORT}", api_prefixes: ["", "/api", "/api/v1"],
    start: { command: `exec node ${ctrl}`, env, timeout_seconds: 30 },
    database: { url_env: "DATABASE_URL", url: db, stop_command: `docker stop -t 1 ${pg} >/dev/null`, start_command: `docker start ${pg} >/dev/null` },
    token: { roles: ["viewer"], nodes: ["ap.d01.s011"] },
    admin_roles: ["admin"],
    scope: { request: { method: "GET", path: "/api/v1/items" }, ids: "items[].id", node_field: "items[].node", cases: CASES },
    audit: {
      action: { method: "POST", path: "/api/v1/items/i-station/close", body: {}, roles: ["officer"], nodes: ["ap.d01"] },
      denied: { method: "POST", path: "/api/v1/items/i-station/close", body: {}, roles: ["viewer"], nodes: ["ap.d01"] },
    },
    events: { topics: ["audit.event.v1"], wait_seconds: 15 },
    static_scan: { root: scan },
  };
  writeFileSync(out, JSON.stringify(m, null, 2));
}
