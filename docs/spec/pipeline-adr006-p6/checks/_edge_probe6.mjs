#!/usr/bin/env node
// Oracle-owned probe of the Phase 6 edge mounts (D-P6-2). Run by p6-02.sh against the real platform-web image whose
// upstreams all point at the echo stub (_stub.mjs).
//   node _edge_probe6.mjs full <edge base url>   /iqw/ and /knowledge/ mounts + their API prefixes; existing domains unchanged
//   node _edge_probe6.mjs bare <edge base url>   image started without the IQW_* / KNOWLEDGE_* host variables
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));
const [, , mode, base] = process.argv;
async function req(path, headers = {}) {
  const res = await fetch(base + path, { headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json, location: res.headers.get("location") };
}
const stubbed = (r) => r.json?.stub === true;
const MOUNTS = [{ aud: "iqw", mount: "iqw", ui: "iqw-ui", api: "iqw-api", path: "/api/iqw/v1/cases?limit=5" },
  { aud: "knowledge", mount: "knowledge", ui: "knowledge-ui", api: "knowledge-api", path: "/api/knowledge/v1/documents?limit=5" }];
async function full() {
  for (const m of MOUNTS) {
    let r = await req(`/${m.mount}/`, { accept: "text/html" });
    check(stubbed(r) && r.json.host.startsWith(m.ui) && r.json.url === `/${m.mount}/`, `/${m.mount}/ served by ${m.ui} with the mount path kept`, `status ${r.status} host ${r.json?.host} url ${r.json?.url}`);
    r = await req(`/${m.mount}`);
    check(r.status === 301 && (r.location ?? "").endsWith(`/${m.mount}/`), `/${m.mount} redirects to /${m.mount}/`, `status ${r.status}`);
    r = await req(m.path);
    check(r.status === 401 && !stubbed(r), `${m.path.split("?")[0]} without a token -> 401 at the edge`, `status ${r.status}`);
    r = await req(m.path, { authorization: "Bearer oracle.token.value" });
    check(stubbed(r) && r.json.host.startsWith(m.api), `${m.aud}: Bearer request proxied to ${m.api}`, `status ${r.status} host ${r.json?.host}`);
    check(r.json?.url === m.path.replace(`/api/${m.aud}/`, "/api/"), `${m.aud}: path rewritten /api/${m.aud}/... -> /api/...`, `got ${r.json?.url}`);
    r = await req(m.path, { cookie: `pp_at_${m.aud}=oracle-cookie-value` });
    check(stubbed(r) && r.json.host.startsWith(m.api), `${m.aud}: cookie pp_at_${m.aud} accepted`, `status ${r.status}`);
    r = await req(m.path, { cookie: "pp_at_dopams=oracle-cookie-value" });
    check(r.status === 401 && !stubbed(r), `${m.aud}: another audience's cookie -> 401`, `status ${r.status}`);
    r = await req(m.path, { authorization: "Bearer x", "x-platform-claims": '{"forged":true}' });
    check(stubbed(r) && !("x-platform-claims" in (r.json.headers ?? {})), `${m.aud}: X-Platform-Claims stripped`);
  }
  let r = await req("/api/dopams/v1/auth/me", { cookie: "pp_at_dopams=oracle" });
  check(stubbed(r) && r.json.host.startsWith("dopams-api"), "existing domain route /api/dopams/ unchanged");
  r = await req("/api/read-models/v1/search?q=x", { authorization: "Bearer x" });
  check(stubbed(r) && r.json.host.startsWith("read-models-api"), "Phase 5 route /api/read-models/ unchanged");
  r = await req("/", { accept: "text/html" });
  check(r.status === 200 && /<html/i.test(r.text) && !stubbed(r), "/ still served by the platform-web SPA", `status ${r.status}`);
}
async function bare() {
  const r = await req("/");
  check(r.status === 200 && /<html/i.test(r.text), "edge starts without IQW_* / KNOWLEDGE_* host variables");
  for (const m of MOUNTS) {
    const x = await req(m.path, { authorization: "Bearer x" });
    check(!stubbed(x) && x.status >= 400, `${m.aud} API not routed when its host variables are unset`, `status ${x.status}`);
    const u = await req(`/${m.mount}/`);
    check(!stubbed(u), `/${m.mount}/ not proxied when its host variables are unset`, `status ${u.status}`);
  }
}
({ full, bare })[mode]().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
