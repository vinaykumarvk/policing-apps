#!/usr/bin/env node
// Oracle-owned CCTNS change-feed stub for P4-02 (the external CCTNS API contract the connector already speaks:
// apps/cctns-simulator/src/routes/changes.ts + oauth/routes.ts). Serves a fixed feed of three changes, prints
// "PORT=<n>" then "LAST_SEQ=<n>" and "EXPECT_FIRS=<id:ver,...>", and counts calls on stderr.
//   node _cctns_stub.mjs     (listens on 0.0.0.0, random port; containers reach it via host.docker.internal)
import http from "node:http";
const BASE = Date.now();
const FEED = [
  { change_seq: 101, fir_id: 700001, ps_cd: "PS0412", fir_reg_num: "0412/2026/7001", record_version: 1, change_type: "INSERT" },
  { change_seq: 102, fir_id: 700002, ps_cd: "PS0413", fir_reg_num: "0413/2026/7002", record_version: 1, change_type: "INSERT" },
  { change_seq: 103, fir_id: 700001, ps_cd: "PS0412", fir_reg_num: "0412/2026/7001", record_version: 2, change_type: "UPDATE" },
].map((c, i) => ({ ...c, changed_at: new Date(BASE - (3 - i) * 1000).toISOString() }));
const TOKEN = `stub-${process.pid}`;
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "POST" && u.pathname === "/cctns/v1/oauth/token") {
    if (!/^Basic /.test(req.headers.authorization ?? "")) return json(res, 401, { error: "invalid_client" });
    return json(res, 200, { access_token: TOKEN, token_type: "Bearer", expires_in: 3600, scope: "cctns.fir.read cctns.person.read cctns.changes.read" });
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: { code: "UNAUTHORIZED" } });
  if (req.method === "GET" && u.pathname === "/cctns/v1/changes") {
    const after = Number(u.searchParams.get("after") ?? "0"), limit = Number(u.searchParams.get("limit") ?? "500");
    const rest = FEED.filter((c) => c.change_seq > after);
    const items = rest.slice(0, limit);
    process.stderr.write(`changes after=${after} -> ${items.length}\n`);
    return json(res, 200, { items, next_after: items.length ? items[items.length - 1].change_seq : after, has_more: rest.length > limit, watermark: FEED[FEED.length - 1].change_seq });
  }
  return json(res, 404, { error: { code: "NOT_FOUND" } });
});
srv.listen(0, "0.0.0.0", () => {
  console.log(`PORT=${srv.address().port}`);
  console.log(`LAST_SEQ=${FEED[FEED.length - 1].change_seq}`);
  console.log(`EXPECT_FIRS=${FEED.map((c) => `${c.fir_id}:${c.record_version}`).join(",")}`);
});
