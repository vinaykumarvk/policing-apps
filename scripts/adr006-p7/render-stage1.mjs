#!/usr/bin/env node
// ADR-006 P7 cloud rollout, STAGE 1 (code + tracing): one deployable's Knative Service from the cloudrun overlay, minus
// everything that belongs to stage 2 (internal caller auth, Direct VPC egress, internal ingress).
//
//   node scripts/adr006-p7/render-stage1.mjs --service <deployable> --image <ref@sha256:..> --live <describe --format=json file> [--tag p7s1] [--seq 1]
//
// Traffic stays 100% on the revision serving now; the new revision gets the tag at 0%. The result is compared with the
// live service, and the script exits 1, printing no YAML, when anything outside ALLOWED changes. Differences go to
// stderr as names only (never values: live env may hold secrets).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { render } from "../render-manifests.mjs";

const EDGE = "https://police-case-history.adssoftek.com";
const INGRESS = "run.googleapis.com/ingress";
const VPC = ["run.googleapis.com/network-interfaces", "run.googleapis.com/vpc-access-egress"];
const CALLER_ENV = ["INTERNAL_CALLER_AUTH", "INTERNAL_CALLER_EMAILS", "INTERNAL_CALLER_AUDIENCE"];
// Public values, plain on the live services; the overlay reads them from Secret Manager secrets that do not exist yet.
const KEEP_LIVE_ENV = ["PLATFORM_TOKEN_JWKS_URL", "PLATFORM_TOKEN_PUBLIC_KEYS"];
export const ALLOWED = new Set(["image", "env.OTEL_EXPORTER_OTLP_ENDPOINT", "env.OTEL_SERVICE_NAME", "env.EDGE_TRACE_SAMPLE_RATIO"]);
// Written by the client or the server on each deploy, not configuration.
const NOISE = /^(run\.googleapis\.com\/(client-name|client-version|operation-id|ingress-status|urls|build-.*|lastUpdatedTime)|serving\.knative\.dev\/.*|client\.knative\.dev\/.*)$/;

export function servingRevision(live) {
  const t = (live.status?.traffic ?? []).filter((x) => x.percent > 0);
  if (t.length !== 1 || t[0].percent !== 100 || !t[0].revisionName) throw new Error("no single revision serves 100%");
  return t[0].revisionName;
}

export function toStage1(doc, live, tag, seq = 1) {
  const d = structuredClone(doc);
  const name = d.metadata.name;
  d.metadata.annotations = { ...d.metadata.annotations, [INGRESS]: live.metadata.annotations?.[INGRESS] ?? "all" };
  const tm = (d.spec.template.metadata ??= {});
  for (const k of VPC) delete tm.annotations?.[k];
  // Cloud Run rejects Kubernetes-style label keys (app.kubernetes.io/name); its own location label is the exception.
  for (const m of [d.metadata, tm]) for (const k of Object.keys(m.labels ?? {})) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(k) && k !== "cloud.googleapis.com/location") delete m.labels[k];
  }
  const c = d.spec.template.spec.containers[0];
  c.env = (c.env ?? []).filter((e) => !CALLER_ENV.includes(e.name));
  const liveEnv = live.spec.template.spec.containers[0].env ?? [];
  c.env = c.env.map((e) => (KEEP_LIVE_ENV.includes(e.name) ? structuredClone(liveEnv.find((x) => x.name === e.name) ?? e) : e));
  if (name === "kavach-api") {
    const e = c.env.find((x) => x.name === "PLATFORM_API_URL");
    if (!e) throw new Error("kavach-api: PLATFORM_API_URL missing");
    e.value = EDGE; // stage 2 moves it to platform-api's own URL
  }
  tm.name = `${name}-${tag}-${seq}`;
  d.spec.traffic = [{ revisionName: servingRevision(live), percent: 100 }, { revisionName: tm.name, tag, percent: 0 }];
  return d;
}

const canon = (v) => (v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : Array.isArray(v) ? v.map(canon) : v);

function flat(d) {
  const out = {};
  const put = (k, v) => { if (v !== undefined) out[k] = JSON.stringify(canon(v)); };
  for (const [k, v] of Object.entries(d.metadata.annotations ?? {})) if (!NOISE.test(k)) put(`service-annotation.${k}`, v);
  for (const [k, v] of Object.entries(d.spec.template.metadata?.annotations ?? {})) if (!NOISE.test(k)) put(`annotation.${k}`, v);
  const { containers, ...spec } = d.spec.template.spec;
  for (const [k, v] of Object.entries(spec)) put(`spec.${k}`, v);
  put("containers", containers.length);
  const { env = [], image, name: _n, ...rest } = containers[0];
  put("image", image);
  for (const e of env) put(`env.${e.name}`, e.valueFrom ?? e.value ?? "");
  for (const [k, v] of Object.entries(rest)) put(`container.${k}`, v);
  return out;
}

/** Names of the fields that differ between the live service and the rendered one. */
export function changes(live, next) {
  const a = flat(live), b = flat(next);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort()
    .map((k) => ({ key: k, kind: a[k] === undefined ? "added" : b[k] === undefined ? "removed" : "changed" }));
}

function main() {
  const a = {};
  for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
  if (!a.service || !a.image || !a.live) { console.error("usage: render-stage1.mjs --service <s> --image <ref> --live <json> [--tag p7s1] [--seq 1]"); process.exit(2); }
  const live = JSON.parse(readFileSync(a.live, "utf8"));
  if (live.metadata?.name !== a.service) throw new Error(`--live is ${live.metadata?.name}, not ${a.service}`);
  const next = toStage1(YAML.parse(render({ overlay: "cloudrun", service: a.service, image: a.image })), live, a.tag ?? "p7s1", a.seq ?? 1);
  const diff = changes(live, next);
  // The four services with their own serve command gain the telemetry preload in front of it, nothing else.
  const args = (d) => d.spec.template.spec.containers[0].args ?? [];
  const preload = JSON.stringify(args(next)) === JSON.stringify(["--import", "./packages/api-core/dist/telemetry/register.js", ...args(live)]);
  const ok = (k) => ALLOWED.has(k) || (k === "container.args" && preload);
  for (const x of diff) console.error(`${ok(x.key) ? "ok " : "BAD"} ${a.service} ${x.kind} ${x.key}`);
  if (diff.some((x) => !ok(x.key))) { console.error(`render-stage1: ${a.service} has changes outside stage 1`); process.exit(1); }
  process.stdout.write(YAML.stringify(next));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
