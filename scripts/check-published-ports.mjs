#!/usr/bin/env node
/**
 * TS-FR015-OPS-02 / AMB-19 (LLD FR-015 WP-7; LLD FR-007 D-7.2): only the reverse proxy publishes host ports.
 *
 * Usage:
 *   docker compose -f deploy/kavach-demo/docker-compose.yml config --format json \
 *     | node scripts/check-published-ports.mjs [--proxy-conf deploy/kavach-demo/nginx/kavach.conf]
 *   docker compose -f deploy/docker-compose/policing-platform.yml config --format json \
 *     | node scripts/check-published-ports.mjs --local [--proxy-conf deploy/nginx/policing-platform.local.conf]
 *   node scripts/check-published-ports.mjs --file <compose-config.json> …
 *
 * Rules (exit 1 listing service:port on any miss):
 *   demo   — only service `kavach-proxy` has `ports`, exactly container ports 443 and 80, published on host 443 and 80.
 *   --local — only service `platform-proxy` has `ports`, exactly container ports 8443 (host 8443) and 8080 (any host port).
 *   proxy config — the plain-HTTP server block (`listen 80;` demo / `listen 8080;` local) contains nothing but
 *   `listen`, `server_name`, `server_tokens` and `location / { return 308|301 https://… }`: no proxy_pass/root/alias.
 *   The TLS server block must say `ssl_protocols TLSv1.3;` and nothing older.
 * Defaults: --proxy-conf defaults to the demo / local proxy file for the mode; `--no-proxy-conf` skips the config rules.
 * Exit 2 on usage / parse errors.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function usage(msg) {
  console.error(`check-published-ports: ${msg}`);
  process.exit(2);
}

export function parseArgs(argv) {
  const opts = { local: false, proxyConf: undefined, noProxyConf: false, file: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--local") opts.local = true;
    else if (a === "--proxy-conf") opts.proxyConf = argv[++i];
    else if (a === "--no-proxy-conf") opts.noProxyConf = true;
    else if (a === "--file") opts.file = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

/** Normalise a compose `ports` entry (long JSON form from `config --format json`, or short string form). */
export function normalisePort(p) {
  if (typeof p === "string" || typeof p === "number") {
    const s = String(p).replace(/\/(tcp|udp)$/, "");
    const parts = s.split(":");
    const target = Number(parts[parts.length - 1]);
    const published = parts.length >= 2 ? parts[parts.length - 2] : "";
    const host_ip = parts.length === 3 ? parts[0] : "";
    return { target, published: String(published), host_ip };
  }
  return { target: Number(p.target), published: p.published === undefined ? "" : String(p.published), host_ip: p.host_ip ?? "" };
}

/** Port rules over a `docker compose config --format json` document. Returns a list of problems. */
export function checkCompose(config, { local }) {
  const problems = [];
  const proxy = local ? "platform-proxy" : "kavach-proxy";
  const services = config?.services ?? {};
  if (!services[proxy]) problems.push(`${proxy}: proxy service missing`);
  for (const [name, svc] of Object.entries(services)) {
    const ports = (svc.ports ?? []).map(normalisePort);
    if (name !== proxy) {
      for (const p of ports) problems.push(`${name}:${p.published || "?"}->${p.target} publishes a host port (only ${proxy} may)`);
      continue;
    }
    const want = local ? [8443, 8080] : [443, 80];
    const targets = ports.map((p) => p.target).sort((a, b) => a - b);
    for (const p of ports) {
      if (!want.includes(p.target)) problems.push(`${name}:${p.published || "?"}->${p.target} is not one of ${want.join("/")}`);
      if (!local && p.published !== String(p.target)) problems.push(`${name}:${p.published}->${p.target} must be published on host port ${p.target}`);
      if (local && p.target === 8443 && p.published !== "8443") problems.push(`${name}:${p.published}->8443 must be published on host port 8443`);
    }
    for (const w of want) if (!targets.includes(w)) problems.push(`${name}: container port ${w} not published`);
    if (new Set(targets).size !== targets.length) problems.push(`${name}: a container port is published twice`);
  }
  return problems;
}

/** Split an nginx config into top-level `server { … }` blocks (comments stripped, brace-matched). */
export function serverBlocks(conf) {
  const text = conf.replace(/#[^\n]*/g, "");
  const blocks = [];
  const re = /\bserver\s*\{/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
    }
    blocks.push(text.slice(m.index + m[0].length, i - 1));
    re.lastIndex = i;
  }
  return blocks;
}

/** Proxy config rules. Returns a list of problems. */
export function checkProxyConf(conf, { local }) {
  const problems = [];
  const httpPort = local ? 8080 : 80;
  const tlsPort = local ? 8443 : 443;
  const blocks = serverBlocks(conf);
  const plain = blocks.filter((b) => new RegExp(`\\blisten\\s+(?:[\\[\\]\\w.:]*:)?${httpPort}\\s*;`).test(b));
  const tls = blocks.filter((b) => new RegExp(`\\blisten\\s+(?:[\\[\\]\\w.:]*:)?${tlsPort}\\s+ssl\\b`).test(b));
  if (plain.length === 0) problems.push(`proxy conf: no 'listen ${httpPort};' server block`);
  if (tls.length === 0) problems.push(`proxy conf: no 'listen ${tlsPort} ssl' server block`);
  for (const b of blocks) {
    if (/\blisten\s+[^;]*\b\d+\s*;/.test(b) && !plain.includes(b) && !tls.includes(b)) {
      const l = /\blisten\s+([^;]*);/.exec(b)?.[1];
      problems.push(`proxy conf: unexpected plain listener 'listen ${l};'`);
    }
  }
  for (const b of plain) {
    // allowed: listen, server_name, server_tokens, and exactly `location / { return 308|301 https://…; }`
    const loc = /\blocation\s+\/\s*\{([^}]*)\}/.exec(b);
    const rest = b.replace(/\blocation\s+\/\s*\{[^}]*\}/, "");
    const stmts = rest.split(";").map((s) => s.trim()).filter(Boolean);
    for (const s of stmts) {
      if (!/^(listen|server_name|server_tokens)\b/.test(s)) problems.push(`proxy conf: listen ${httpPort} block has directive '${s.split(/\s+/)[0]}' (only 'location / { return 308 https://… }' allowed)`);
    }
    if (!loc) problems.push(`proxy conf: listen ${httpPort} block has no 'location / { return 308 … }'`);
    else {
      const inner = loc[1].split(";").map((s) => s.trim()).filter(Boolean);
      if (inner.length !== 1 || !/^return\s+30[18]\s+https:\/\//.test(inner[0])) {
        problems.push(`proxy conf: listen ${httpPort} 'location /' must only 'return 308 https://…' (found: ${inner.join("; ") || "nothing"})`);
      }
    }
    if (/\b(proxy_pass|root|alias|fastcgi_pass|uwsgi_pass|grpc_pass)\b/.test(b)) problems.push(`proxy conf: listen ${httpPort} block serves content (proxy_pass/root/alias)`);
  }
  for (const b of tls) {
    const proto = /\bssl_protocols\s+([^;]*);/.exec(b);
    if (!proto) problems.push(`proxy conf: listen ${tlsPort} block has no ssl_protocols (nginx default includes TLSv1.2)`);
    else if (proto[1].trim() !== "TLSv1.3") problems.push(`proxy conf: ssl_protocols '${proto[1].trim()}' (TLSv1.3 only)`);
  }
  return problems;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    usage(e.message);
  }
  const raw = opts.file ? readFileSync(opts.file, "utf8") : await readStdin();
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    usage("stdin is not `docker compose config --format json` output");
  }
  const problems = checkCompose(config, opts);
  if (!opts.noProxyConf) {
    const conf = opts.proxyConf ?? path.join(ROOT, opts.local ? "deploy/nginx/policing-platform.local.conf" : "deploy/kavach-demo/nginx/kavach.conf");
    if (!existsSync(conf)) usage(`proxy config ${conf} not found`);
    problems.push(...checkProxyConf(readFileSync(conf, "utf8"), opts));
  }
  const svcCount = Object.keys(config.services ?? {}).length;
  if (problems.length) {
    for (const p of problems) console.error(`FAIL ${p}`);
    console.error(`check-published-ports: ${problems.length} problem(s) over ${svcCount} services`);
    process.exit(1);
  }
  console.log(`check-published-ports: OK — ${svcCount} services; only ${opts.local ? "platform-proxy publishes 8443 + 8080" : "kavach-proxy publishes 443 + 80"}; plain-HTTP block redirects only; TLSv1.3 only`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
