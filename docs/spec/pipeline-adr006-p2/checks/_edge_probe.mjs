#!/usr/bin/env node
// Oracle-owned probe of the platform-web edge (D-P2-1, D-P2-2). Run by p2-02.sh against the real platform-web image
// whose upstreams all point at the echo stub (_stub.mjs).
//   node _edge_probe.mjs full <edge base url>      every route and rule
//   node _edge_probe.mjs bare <edge base url>      image started with no domain variables
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));

const [, , mode, base] = process.argv;
if (!base) { console.error("usage: _edge_probe.mjs full|bare <base>"); process.exit(2); }

async function req(path, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(base + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json };
}
const stubbed = (r) => r.json?.stub === true;
const errCode = (r) => r.json?.error?.code;

const MOUNTS = [
  { aud: "dopams", ui: "/dopams/", uiHost: "dopams-ui", apiHost: "dopams-api" },
  { aud: "forensic", ui: "/forensic/", uiHost: "forensic-ui", apiHost: "forensic-api" },
  { aud: "social-media", ui: "/social/", uiHost: "social-media-ui", apiHost: "social-media-api" },
  { aud: "kavach", ui: "/kavach/", uiHost: "kavach-ui", apiHost: "kavach-api" },
];
const STRIP = ["x-platform-claims", "x-platform-claims-verified", "x-platform-launch", "x-platform-launched", "x-platform-route"];
const hostile = {
  "X-Platform-Claims": '{"subject":{"user_id":"forged"}}',
  "X-Platform-Claims-Verified": "true",
  "X-Platform-Launch": "true",
  "X-Platform-Launched": "true",
  "X-Platform-Route": "true",
  "X-Platform-Edge": "1",
  "X-Request-Id": "client-supplied-request-id",
};
const securityHeaders = (r, where) => {
  check(/max-age=\d+/.test(r.headers.get("strict-transport-security") ?? ""), `HSTS on ${where}`);
  check((r.headers.get("x-content-type-options") ?? "") === "nosniff", `nosniff on ${where}`);
};

async function full() {
  // platform-web itself
  let r = await req("/");
  check(r.status === 200 && /text\/html/.test(r.headers.get("content-type") ?? "") && !stubbed(r), "GET / serves platform-web HTML", `status ${r.status}`);
  securityHeaders(r, "/");
  r = await req("/login");
  check(r.status === 200 && !stubbed(r), "GET /login falls back to the platform-web SPA", `status ${r.status}`);

  for (const m of MOUNTS) {
    // UI mount: full path preserved, Host = UI upstream, X-Platform-Edge: 1 added
    r = await req(`${m.ui}assets/app.js?v=1`);
    check(stubbed(r) && r.json.host.startsWith(m.uiHost), `${m.ui} proxied to ${m.uiHost}`, `status ${r.status} host ${r.json?.host}`);
    check(r.json?.url === `${m.ui}assets/app.js?v=1`, `${m.ui} full path preserved`, `got ${r.json?.url}`);
    check(r.json?.headers?.["x-platform-edge"] === "1", `${m.ui} upstream gets X-Platform-Edge: 1`);
    securityHeaders(r, m.ui);
    r = await req(m.ui.slice(0, -1));
    check(r.status === 301 && (r.headers.get("location") ?? "").endsWith(m.ui), `${m.ui.slice(0, -1)} -> 301 ${m.ui}`, `status ${r.status} location ${r.headers.get("location")}`);

    // API prefix: rewrite, Host, request id, stripping, cookie forwarded
    const cookie = `other=1; pp_at_${m.aud}=tok-${m.aud}`;
    r = await req(`/api/${m.aud}/v1/things?a=1&b=two`, { headers: { cookie, ...hostile } });
    check(stubbed(r) && r.json.host.startsWith(m.apiHost), `/api/${m.aud}/ proxied to ${m.apiHost}`, `status ${r.status} host ${r.json?.host}`);
    check(r.json?.url === "/api/v1/things?a=1&b=two", `/api/${m.aud}/v1/things -> /api/v1/things (query kept)`, `got ${r.json?.url}`);
    const rid = r.json?.headers?.["x-request-id"] ?? "";
    check(/^[0-9a-f]{32}$/.test(rid), `/api/${m.aud}/ upstream X-Request-Id is the edge's $request_id`, `got ${rid}`);
    check(r.json?.headers?.["x-correlation-id"] === rid, `/api/${m.aud}/ X-Correlation-ID = X-Request-Id`);
    check(r.headers.get("x-request-id") === rid, `/api/${m.aud}/ response echoes X-Request-Id`, `got ${r.headers.get("x-request-id")}`);
    const leaked = STRIP.filter((h) => (r.json?.headers?.[h] ?? "") !== "");
    check(leaked.length === 0, `/api/${m.aud}/ strips client x-platform-* headers`, leaked.join(","));
    check((r.json?.headers?.cookie ?? "").includes(`pp_at_${m.aud}=tok-${m.aud}`), `/api/${m.aud}/ forwards the access cookie`);
    securityHeaders(r, `/api/${m.aud}/`);

    r = await req(`/api/${m.aud}/v1/things`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ x: "y".repeat(1024) }) });
    check(stubbed(r) && r.json.method === "POST" && r.json.size > 1024, `/api/${m.aud}/ POST body forwarded`);

    // token presence (D-P2-2)
    r = await req(`/api/${m.aud}/v1/things`);
    check(r.status === 401 && errCode(r) === "TOKEN_MISSING" && !stubbed(r), `/api/${m.aud}/ without token -> edge 401 TOKEN_MISSING`, `status ${r.status} code ${errCode(r)}`);
    check(/application\/json/.test(r.headers.get("content-type") ?? ""), `/api/${m.aud}/ 401 is application/json`);
    const other = MOUNTS.find((x) => x.aud !== m.aud);
    r = await req(`/api/${m.aud}/v1/things`, { headers: { cookie: `pp_at_${other.aud}=tok` } });
    check(r.status === 401 && !stubbed(r), `/api/${m.aud}/ with only pp_at_${other.aud} -> 401`, `status ${r.status}`);
    r = await req(`/api/${m.aud}/v1/things`, { headers: { cookie: `xpp_at_${m.aud}=tok; pp_at_${m.aud}x=tok` } });
    check(r.status === 401 && !stubbed(r), `/api/${m.aud}/ look-alike cookie names -> 401`, `status ${r.status}`);
    r = await req(`/api/${m.aud}/v1/things`, { headers: { authorization: "Bearer abc.def.ghi" } });
    check(stubbed(r) && r.json.headers.authorization === "Bearer abc.def.ghi", `/api/${m.aud}/ Bearer passes to the API`, `status ${r.status}`);
    r = await req(`/api/${m.aud}/v1/things`, { headers: { authorization: "Basic YTpi" } });
    check(r.status === 401 && !stubbed(r), `/api/${m.aud}/ Basic auth -> 401`, `status ${r.status}`);
  }

  // platform-api routes: no presence check, stripping + request id still applied
  r = await req("/api/v1/platform/auth/session?x=1", { headers: hostile });
  check(stubbed(r) && r.json.host.startsWith("platform-api") && r.json.url === "/api/v1/platform/auth/session?x=1", "/api/v1/platform/ proxied unchanged to platform-api without a token", `status ${r.status} url ${r.json?.url}`);
  const leaked = STRIP.filter((h) => (r.json?.headers?.[h] ?? "") !== "");
  check(leaked.length === 0, "/api/v1/platform/ strips client x-platform-* headers", leaked.join(","));
  check(/^[0-9a-f]{32}$/.test(r.json?.headers?.["x-request-id"] ?? ""), "/api/v1/platform/ upstream X-Request-Id overwritten by the edge", r.json?.headers?.["x-request-id"]);
  r = await req("/domains/dopams");
  check(stubbed(r) && r.json.host.startsWith("platform-api") && r.json.url === "/domains/dopams", "/domains/dopams proxied to platform-api");

  // kavach legacy alias and tiles
  r = await req("/kavach/api/v1/alerts?z=1", { headers: { cookie: "pp_at_kavach=t" } });
  check(stubbed(r) && r.json.host.startsWith("kavach-api") && r.json.url === "/api/v1/alerts?z=1", "/kavach/api/ alias -> kavach-api /api/", `host ${r.json?.host} url ${r.json?.url}`);
  r = await req("/kavach/api/v1/alerts");
  check(r.status === 401 && errCode(r) === "TOKEN_MISSING", "/kavach/api/ alias applies the token presence rule", `status ${r.status}`);
  r = await req("/tiles/ap.pmtiles");
  check(stubbed(r) && r.json.host.startsWith("kavach-ui") && r.json.url === "/tiles/ap.pmtiles", "/tiles/ -> kavach-ui");

  // unknown API prefix
  r = await req("/api/iqw-nope/v1/x", { headers: { cookie: "pp_at_iqw-nope=t" } });
  check(r.status === 404 && errCode(r) === "NOT_FOUND" && !stubbed(r), "unknown /api/<x>/ -> 404 JSON NOT_FOUND", `status ${r.status} code ${errCode(r)}`);
  check(!/<html/i.test(r.text), "unknown /api/<x>/ is not the SPA index");

  // body limit 26m
  const big = new Uint8Array(27 * 1024 * 1024);
  r = await req("/api/dopams/v1/upload", { method: "POST", headers: { cookie: "pp_at_dopams=t", "content-type": "application/octet-stream" }, body: big });
  check(r.status === 413, "27 MiB body -> 413", `status ${r.status}`);

  // rate limit last: 30 r/s burst 60 per client
  await new Promise((s) => setTimeout(s, 2500));
  const statuses = await Promise.all(Array.from({ length: 200 }, () => req("/api/dopams/v1/ping", { headers: { cookie: "pp_at_dopams=t" } }).then((x) => x)));
  const n200 = statuses.filter((x) => x.status === 200).length;
  const limited = statuses.filter((x) => x.status === 429);
  check(limited.length > 0, "burst of 200 -> some 429", `200s=${n200}`);
  check(n200 >= 30, "burst of 200 -> at least 30 pass", `200s=${n200}`);
  check(n200 <= 150, "burst of 200 -> at most 150 pass (30 r/s, burst 60)", `200s=${n200}`);
  check(limited.every((x) => errCode(x) === "RATE_LIMITED"), "429 body is {error:{code:RATE_LIMITED}}");
}

async function bare() {
  let r = await req("/");
  check(r.status === 200 && !stubbed(r), "edge without domain variables starts and serves platform-web", `status ${r.status}`);
  r = await req("/api/dopams/v1/x", { headers: { cookie: "pp_at_dopams=t" } });
  check(r.status === 404 && !stubbed(r), "edge without DOPAMS_* variables does not route /api/dopams/", `status ${r.status}`);
  r = await req("/api/v1/platform/auth/session");
  check(stubbed(r) && r.json.host.startsWith("platform-api"), "edge without domain variables still proxies platform-api");
}

try {
  if (mode === "full") await full();
  else if (mode === "bare") await bare();
  else { console.error("unknown mode"); process.exit(2); }
} catch (e) {
  red(`probe crashed: ${e?.stack ?? e}`);
}
process.exit(fail);
