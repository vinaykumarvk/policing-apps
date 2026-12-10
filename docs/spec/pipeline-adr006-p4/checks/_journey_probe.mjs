#!/usr/bin/env node
// Oracle-owned API-level journey through the running one-URL stack (ADR exit criterion; D-P2-3, D-P2-4). Run by p4-06.sh (carried from Phase 2/3).
//   EDGE_URL ONE_URL_USER ONE_URL_PASSWORD ONE_URL_OTP node _journey_probe.mjs
// The local edge uses a self-signed certificate; p2-06.sh sets NODE_TLS_REJECT_UNAUTHORIZED=0 for this process only.
let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));

const EDGE = process.env.EDGE_URL.replace(/\/+$/, "");
const edgeOrigin = new URL(EDGE).origin;
const MOUNTS = [
  { aud: "dopams", ui: "/dopams/", slug: "dopams" },
  { aud: "forensic", ui: "/forensic/", slug: "forensic" },
  { aud: "social-media", ui: "/social/", slug: "social-media" },
  { aud: "kavach", ui: "/kavach/", slug: "kavach" },
];
const jar = new Map(); // name -> {value, path}
const setCookies = (res) => (typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []);
function absorb(res) {
  for (const sc of setCookies(res)) {
    const [pair, ...attrs] = sc.split(";").map((s) => s.trim());
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq), value = pair.slice(eq + 1);
    const path = (attrs.find((a) => /^path=/i.test(a)) ?? "Path=/").slice(5);
    const maxAge = attrs.find((a) => /^max-age=/i.test(a));
    if (value === "" || (maxAge && Number(maxAge.slice(8)) <= 0)) jar.delete(name);
    else jar.set(name, { value, path });
  }
}
const cookieFor = (path) => [...jar].filter(([, c]) => path.startsWith(c.path)).map(([n, c]) => `${n}=${c.value}`).join("; ");
async function call(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const h = { accept: "application/json", ...headers };
  const c = cookie ?? cookieFor(path);
  if (c) h.cookie = c;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await fetch(EDGE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { res, status: res.status, text, json };
}

async function main() {
  // 1. one sign-in
  let r = await call("/api/v1/platform/auth/login", { method: "POST", body: { username: process.env.ONE_URL_USER, password: process.env.ONE_URL_PASSWORD, totp: process.env.ONE_URL_OTP } });
  absorb(r.res);
  check(r.status === 200, "platform sign-in at the edge", `status ${r.status} ${r.text.slice(0, 120)}`);
  if (r.status !== 200) return;

  for (const m of MOUNTS) {
    // 2. access cookie per audience: host-only, path-scoped (D-P2-3)
    r = await call("/api/v1/platform/auth/token", { method: "POST", body: { audience: m.aud } });
    const sc = setCookies(r.res).find((s) => s.startsWith(`pp_at_${m.aud}=`)) ?? "";
    check(r.status === 200, `token endpoint ${m.aud}`, `status ${r.status}`);
    check(/;\s*Path=\/api\/[a-z-]+\/(;|$)/i.test(sc) && sc.includes(`Path=/api/${m.aud}/`), `pp_at_${m.aud} Path=/api/${m.aud}/`, sc.replace(/=[^;]{20,}/, "=<token>"));
    check(!/;\s*Domain=/i.test(sc), `pp_at_${m.aud} has no Domain attribute`);
    check(/;\s*HttpOnly/i.test(sc) && /;\s*SameSite=Strict/i.test(sc) && /;\s*Secure/i.test(sc), `pp_at_${m.aud} HttpOnly; SameSite=Strict; Secure`);
    check(!/eyJ[A-Za-z0-9_-]{10,}\./.test(r.text), `token endpoint body carries no token (${m.aud})`);
    absorb(r.res);

    // 3. the domain API answers through the edge with that cookie only
    r = await call(`/api/${m.aud}/v1/auth/me`);
    check(r.status === 200, `GET /api/${m.aud}/v1/auth/me with the cookie -> 200`, `status ${r.status} ${r.text.slice(0, 120)}`);
    check(/^[0-9a-f]{32}$/.test(r.res.headers.get("x-request-id") ?? ""), `/api/${m.aud}/ response carries the edge request id`);
    r = await call(`/api/${m.aud}/v1/auth/me`, { cookie: "" });
    check(r.status === 401, `GET /api/${m.aud}/v1/auth/me without a cookie -> 401`, `status ${r.status}`);

    // 4. the mount serves the UI on the same host; the launch lands on it
    r = await call(m.ui, { headers: { accept: "text/html" } });
    check(r.status === 200 && /<html/i.test(r.text), `${m.ui} serves the ${m.aud} UI on the edge host`, `status ${r.status}`);
    r = await call(`/domains/${m.slug}`, { headers: { accept: "text/html" } });
    const loc = r.res.headers.get("location") ?? "";
    const target = loc ? new URL(loc, EDGE) : null;
    check(r.status === 302 && target && target.origin === edgeOrigin && target.pathname === m.ui, `/domains/${m.slug} -> 302 ${m.ui} on the same origin`, `status ${r.status} location ${loc}`);
  }

  // 5. a token for one audience is refused by another (cookie name of the other audience, value of this one)
  const a = jar.get("pp_at_dopams")?.value, b = jar.get("pp_at_forensic")?.value;
  if (a && b) {
    r = await call("/api/forensic/v1/auth/me", { cookie: `pp_at_forensic=${a}` });
    check(r.status === 401, "dopams token under pp_at_forensic -> 401 at forensic", `status ${r.status}`);
  } else red("cookies for dopams/forensic missing from the jar");

  // 6. logout ends access everywhere
  r = await call("/api/v1/platform/auth/logout", { method: "POST", body: {} });
  const cleared = setCookies(r.res);
  check(r.status >= 200 && r.status < 300, "logout", `status ${r.status}`);
  for (const m of MOUNTS) {
    const c = cleared.find((s) => s.startsWith(`pp_at_${m.aud}=`)) ?? "";
    check(c.includes(`Path=/api/${m.aud}/`) && (/Max-Age=0/i.test(c) || /Expires=Thu, 01 Jan 1970/i.test(c)), `logout clears pp_at_${m.aud} at Path=/api/${m.aud}/`, c.slice(0, 120));
  }
  absorb(r.res);
  r = await call("/api/v1/platform/auth/token", { method: "POST", body: { audience: "dopams" } });
  check(r.status === 401, "token endpoint after logout -> 401", `status ${r.status}`);
}
main().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
