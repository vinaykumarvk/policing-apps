#!/usr/bin/env node
// Oracle-owned probe of one domain UI image (D-P2-5). Run by p2-04.sh.
//   node _ui_probe.mjs <base url> <mount> edge <edge origin>   image started with PLATFORM_EDGE_ORIGIN
//   node _ui_probe.mjs <base url> <mount> plain                image started without it (local stack)
import { createHash } from "node:crypto";

let fail = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const red = (m) => { console.log(`  RED  ${m}`); fail = 1; };
const check = (cond, m, extra = "") => (cond ? ok(m) : red(extra ? `${m} (${extra})` : m));
const [, , base, mount, mode, edgeOrigin] = process.argv;
const EDGE = { "x-platform-edge": "1" };
const get = async (path, headers = {}) => {
  const res = await fetch(base + path, { headers, redirect: "manual" });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const tag = `${mount} [${mode}]`;

async function servesBundle(headers) {
  const r = await get(mount, headers);
  check(r.status === 200 && /<html/i.test(r.text), `${tag} ${mount} serves index.html`, `status ${r.status}`);
  const refs = [...r.text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:|data:|#)/.test(u));
  const assets = refs.filter((u) => /\.(js|css)(\?|$)/.test(u));
  check(assets.length > 0, `${tag} index references js/css assets`);
  const wrong = assets.filter((u) => !u.startsWith(`${mount}assets/`));
  check(wrong.length === 0, `${tag} every asset is under ${mount}assets/`, wrong.slice(0, 3).join(" "));
  if (assets[0]) {
    const a = await get(assets[0], headers);
    check(a.status === 200 && a.text.length > 100, `${tag} asset ${assets[0]} served`, `status ${a.status}`);
  }
  // CSP: no sha256 source unless index.html carries that exact inline script (D-P2-5)
  const csp = r.headers.get("content-security-policy") ?? "";
  check(csp.length > 0, `${tag} index.html has a CSP`);
  const inline = [...r.text.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  const hashes = csp.match(/'sha256-[A-Za-z0-9+/=]+'/g) ?? [];
  const stale = hashes.filter((h) => !inline.includes(h));
  check(stale.length === 0, `${tag} CSP has no stale sha256 source`, stale.join(" "));
  const connect = (csp.match(/connect-src([^;]*)/) ?? ["", ""])[1].trim();
  check(connect === "'self'", `${tag} CSP connect-src 'self' only`, `got "${connect}"`);
  return r;
}

async function main() {
  if (mode === "edge") {
    await servesBundle(EDGE);
    for (const p of ["/", mount, `${mount}assets/x.js`, "/some/old/path"]) {
      const r = await get(p);
      check(r.status === 301 && r.headers.get("location") === `${edgeOrigin}${mount}`, `${tag} ${p} without X-Platform-Edge -> 301 ${edgeOrigin}${mount}`, `status ${r.status} location ${r.headers.get("location")}`);
    }
    const api = await get("/api/v1/auth/me", EDGE);
    check(api.status === 404, `${tag} no /api proxy in the UI image`, `status ${api.status}`);
  } else {
    await servesBundle({});
    const api = await get("/api/v1/auth/me");
    check(api.status === 404, `${tag} no /api proxy in the UI image`, `status ${api.status}`);
  }
}
main().catch((e) => red(`probe crashed: ${e?.stack ?? e}`)).finally(() => process.exit(fail));
