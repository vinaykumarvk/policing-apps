#!/usr/bin/env node
// Oracle-owned judge of one conformance-kit run (checks/kit-contract.md §1, §4). Reads the kit's stdout on stdin.
//   node _kitcheck.mjs --expect green|violation:CF-X --only CF-A,CF-B --exit <kit exit code> --label <text>
// green:          exit 0, no FAIL, every required case of every selected check printed as ok.
// violation:CF-X: at least one FAIL of CF-X, no FAIL of any other check, every required case of every selected check
//                 printed (ok or FAIL), exit code = number of FAILs (max 100).
import { readFileSync } from "node:fs";

const REQUIRED = {
  "CF-TOKEN": ["valid", "alg-none", "hs256-jwks-key", "wrong-typ", "wrong-iss", "wrong-aud", "aud-array", "expired", "nbf-future",
    "unknown-kid", "bad-signature", "tampered-payload", "dlg-jwt", "no-token"],
  "CF-NO-LOCAL-LOGIN": ["users-with-password", "db-columns", "db-tables"],
  "CF-SCOPE": ["station", "district", "state", "other"],
  "CF-TRACE": ["span-trace-id", "correlation-echo"],
  "CF-AUDIT": ["action-event", "denied-event"],
  "CF-EVENT-ENVELOPE": ["messages-seen", "envelope-valid", "topic-schema-valid", "producer"],
  "CF-NO-CROSS-DB": ["env-own-db-only", "ready-own-db-only", "static-scan"],
  "CF-HEALTH": ["health-200", "health-no-secrets", "ready-200", "ready-503-db-down", "ready-recovers"],
};
const ROUTE_PATHS = ["auth/login", "login", "auth/refresh", "refresh", "auth/logout", "logout", "sso", "auth/sso", "sso-token",
  "auth/sso-token", "auth/password", "password/reset", "auth/ldap/login", "ldap/login", "auth/otp", "auth/mfa"];

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const expect = arg("--expect") ?? "green";
const only = (arg("--only") ?? Object.keys(REQUIRED).join(",")).split(",").filter(Boolean);
const exitCode = Number(arg("--exit"));
const label = arg("--label") ?? "kit run";
const text = readFileSync(0, "utf8");
const problems = [];
const lines = text.split("\n").filter((l) => l.length > 0);
const cases = []; // {status, cf, name}
for (const l of lines) {
  if (l.startsWith("#")) continue;
  const m = /^(ok|FAIL) (CF-[A-Z-]+) (.+?)(?:: (.*))?$/.exec(l);
  if (!m) { problems.push(`unparseable line: ${l.slice(0, 120)}`); continue; }
  cases.push({ status: m[1], cf: m[2], name: m[3] });
}
for (const l of lines) if (/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|postgres(ql)?:\/\/[^ ]*:[^ @]+@/.test(l)) problems.push("output contains a token or a database URL with credentials");
const last = lines[lines.length - 1] ?? "";
const sm = /^# summary: (\d+) ok, (\d+) FAIL$/.exec(last);
const nOk = cases.filter((c) => c.status === "ok").length, nFail = cases.filter((c) => c.status === "FAIL").length;
if (/^# error:/m.test(text)) problems.push(`kit reported an error: ${(/^# error:.*$/m.exec(text) || [""])[0].slice(0, 160)}`);
if (!sm) problems.push("last line is not '# summary: <n> ok, <m> FAIL'");
else if (Number(sm[1]) !== nOk || Number(sm[2]) !== nFail) problems.push(`summary ${sm[1]}/${sm[2]} does not match the lines ${nOk}/${nFail}`);
if (exitCode !== Math.min(nFail, 100)) problems.push(`exit code ${exitCode}, expected ${Math.min(nFail, 100)} (number of FAILs)`);
for (const c of cases) if (!only.includes(c.cf)) problems.push(`printed ${c.cf} ${c.name} although --only excludes it`);
for (const cf of only) {
  const got = new Set(cases.filter((c) => c.cf === cf).map((c) => c.name));
  for (const n of REQUIRED[cf] ?? []) if (!got.has(n)) problems.push(`missing case ${cf} ${n}`);
  if (cf === "CF-NO-LOCAL-LOGIN") {
    const routes = [...got].filter((n) => n.startsWith("route POST "));
    for (const p of ROUTE_PATHS) if (!routes.some((r) => r.endsWith(`/${p}`))) problems.push(`missing case CF-NO-LOCAL-LOGIN route POST <prefix>/${p}`);
  }
}
const fails = cases.filter((c) => c.status === "FAIL");
if (expect === "green") {
  for (const f of fails) problems.push(`FAIL ${f.cf} ${f.name}`);
} else {
  const want = expect.replace(/^violation:/, "");
  if (!fails.some((f) => f.cf === want)) problems.push(`no FAIL for ${want}: the kit missed the violation`);
  for (const f of fails) if (f.cf !== want) problems.push(`collateral FAIL ${f.cf} ${f.name} (only ${want} is violated)`);
}
if (problems.length === 0) {
  console.log(`  ok   ${label}: ${expect === "green" ? `${nOk} ok, 0 FAIL` : `${expect.replace(/^violation:/, "")} caught (${fails.map((f) => f.name).join(", ")}), nothing else failed`}`);
  process.exit(0);
}
console.log(`  RED  ${label}:`);
for (const p of problems.slice(0, 8)) console.log(`       ${p}`);
if (problems.length > 8) console.log(`       … ${problems.length - 8} more`);
process.exit(1);
