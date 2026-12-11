#!/usr/bin/env node
// Oracle-owned probe of the Phase 5 edge routes (D-P5-5). Run by p5-05.sh against the real platform-web image whose
// upstreams all point at the echo stub (_stub.mjs).
//   node _edge_probe.mjs full <edge base url>     both new API prefixes + the existing domains still routed
//   node _edge_probe.mjs bare <edge base url>     image started without the two new host variables
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));
const [, , mode, base] = process.argv;
async function req(path, headers = {}) {
  const res = await fetch(base + path, { headers, redirect: "manual" });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json };
}
const stubbed = (r) => r.json?.stub === true;
const NEW = [{ aud: "entity-registry", host: "entity-registry-api", path: "/api/entity-registry/v1/candidates?status=open" },
  { aud: "read-models", host: "read-models-api", path: "/api/read-models/v1/search?q=0412" }];

async function full() {
  for (const n of NEW) {
    let r = await req(n.path);
    check(r.status === 401 && !stubbed(r), `${n.path.split("?")[0]} without a token -> 401 at the edge`, `status ${r.status}`);
    r = await req(n.path, { authorization: "Bearer oracle.token.value" });
    check(stubbed(r) && r.json.host.startsWith(n.host), `${n.aud}: Bearer request proxied to ${n.host}`, `status ${r.status} host ${r.json?.host}`);
    check(r.json?.url === n.path.replace(`/api/${n.aud}/`, "/api/"), `${n.aud}: path rewritten /api/${n.aud}/... -> /api/...`, `got ${r.json?.url}`);
    r = await req(n.path, { cookie: `pp_at_${n.aud}=oracle-cookie-value` });
    check(stubbed(r) && r.json.host.startsWith(n.host), `${n.aud}: cookie pp_at_${n.aud} accepted`, `status ${r.status}`);
    r = await req(n.path, { cookie: "pp_at_dopams=oracle-cookie-value" });
    check(r.status === 401 && !stubbed(r), `${n.aud}: another audience's cookie -> 401`, `status ${r.status}`);
    r = await req(n.path, { authorization: "Bearer x", "x-platform-claims": '{"forged":true}' });
    check(stubbed(r) && !("x-platform-claims" in (r.json.headers ?? {})), `${n.aud}: X-Platform-Claims stripped`);
  }
  let r = await req("/api/dopams/v1/auth/me", { cookie: "pp_at_dopams=oracle" });
  check(stubbed(r) && r.json.host.startsWith("dopams-api"), "existing domain route /api/dopams/ unchanged");
  r = await req("/", { accept: "text/html" });
  check(r.status === 200 && /<html/i.test(r.text) && !stubbed(r), "/ still served by the platform-web SPA", `status ${r.status}`);
}
async function bare() {
  const r = await req("/");
  check(r.status === 200 && /<html/i.test(r.text), "edge starts without ENTITY_REGISTRY_API_HOST / READ_MODELS_API_HOST");
  for (const n of NEW) { const x = await req(n.path, { authorization: "Bearer x" }); check(!stubbed(x) && x.status >= 400, `${n.aud} not routed when its host variable is unset`, `status ${x.status}`); }
}
({ full, bare })[mode]().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
