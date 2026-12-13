// Oracle-owned P7-06 check of the manifests (p7-contract.md section 6). Renders every deployable through the repo's
// scripts/render-manifests.mjs, writes the renders to <out dir> (for kubeconform) and compares the cloudrun render with
// the operator's scrubbed Cloud Run snapshot (never committed: SNAPSHOTS dir outside the repo).
//   SNAPSHOTS=<dir> node _manifests_check.mjs <out dir>
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { check, red, failed } from "./_jaeger.mjs";

const ROOT = process.cwd();
const YAML = createRequire(`${ROOT}/package.json`)("yaml");
const OUT = process.argv[2];
const SNAP = process.env.SNAPSHOTS;
const NODE_APIS = ["platform-api", "dopams-api", "forensic-api", "social-media-api", "kavach-api", "case-fir-api", "entity-registry-api", "read-side-api"];
const ALL = [...NODE_APIS, "kavach-analytics", "platform-web", "dopams-ui", "forensic-ui", "social-media-ui", "kavach-ui", "cctns-simulator"];
const SECRETISH = /SECRET|PASSWORD|PASSWD|PRIVATE|API_KEY|_KEY$|TOKEN|DATABASE_URL|DB_URL|CREDENTIAL/i;
const TEMPLATE_ANN = ["autoscaling.knative.dev/minScale", "autoscaling.knative.dev/maxScale", "run.googleapis.com/cloudsql-instances", "run.googleapis.com/vpc-access-egress",
  "run.googleapis.com/network-interfaces", "run.googleapis.com/cpu-throttling", "run.googleapis.com/startup-cpu-boost", "run.googleapis.com/execution-environment"];

const docsOf = (text) => YAML.parseAllDocuments(text).map((d) => d.toJS()).filter(Boolean);
const render = (overlay, svc) => execFileSync("node", ["scripts/render-manifests.mjs", "--overlay", overlay, "--service", svc, "--image", `gcr.io/policing-apps/${svc}:oracle`],
  { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
const ksvc = (docs, name) => docs.find((d) => d.kind === "Service" && String(d.apiVersion).startsWith("serving.knative.dev/") && d.metadata?.name === name);
const ctr = (s) => s?.spec?.template?.spec?.containers?.[0] ?? {};
const envMap = (s) => Object.fromEntries((ctr(s).env ?? []).map((e) => [e.name, e.valueFrom?.secretKeyRef ? `secret:${e.valueFrom.secretKeyRef.name}:${e.valueFrom.secretKeyRef.key}` : String(e.value ?? "")]));

function fields(s) {
  const f = {};
  for (const [k, v] of Object.entries(envMap(s))) f[`env.${k}`] = v;
  for (const [k, v] of Object.entries(ctr(s).resources?.limits ?? {})) f[`resources.limits.${k}`] = String(v);
  f.containerConcurrency = String(s?.spec?.template?.spec?.containerConcurrency ?? "");
  f.timeoutSeconds = String(s?.spec?.template?.spec?.timeoutSeconds ?? "");
  f.serviceAccountName = String(s?.spec?.template?.spec?.serviceAccountName ?? "");
  const ta = s?.spec?.template?.metadata?.annotations ?? {};
  for (const k of TEMPLATE_ANN) if (ta[k] !== undefined) f[`annotations.${k}`] = String(ta[k]);
  const sa = s?.metadata?.annotations ?? {};
  if (sa["run.googleapis.com/ingress"] !== undefined) f["service-annotations.run.googleapis.com/ingress"] = String(sa["run.googleapis.com/ingress"]);
  return f;
}

function main() {
  mkdirSync(OUT, { recursive: true });
  let intended = [];
  try { intended = YAML.parse(readFileSync(`${ROOT}/deploy/manifests/intended-diff.yaml`, "utf8")) ?? []; } catch (e) { red(`deploy/manifests/intended-diff.yaml: ${e.message}`); }
  check(Array.isArray(intended) && intended.every((x) => x?.service && x?.path && String(x?.reason ?? "").length >= 10), "intended-diff.yaml is a list of {service, path, reason (≥ 10 chars)}");
  const used = new Set();
  for (const svc of ALL) {
    check(existsSync(`${ROOT}/deploy/manifests/base/${svc}/kustomization.yaml`) && existsSync(`${ROOT}/deploy/manifests/base/${svc}/service.yaml`), `${svc}: base kustomization.yaml + service.yaml`);
    let cr, op;
    try { cr = render("cloudrun", svc); writeFileSync(`${OUT}/${svc}.cloudrun.yaml`, cr); } catch (e) { red(`${svc}: cloudrun render failed: ${String(e.stderr ?? e.message).slice(0, 300)}`); continue; }
    try { op = render("onprem", svc); writeFileSync(`${OUT}/${svc}.onprem.yaml`, op); } catch (e) { red(`${svc}: onprem render failed: ${String(e.stderr ?? e.message).slice(0, 300)}`); continue; }
    const c = ksvc(docsOf(cr), svc), o = ksvc(docsOf(op), svc);
    if (!check(!!c && !!o, `${svc}: both renders hold one Knative Service named ${svc}`)) continue;
    check(ctr(c).image === `gcr.io/policing-apps/${svc}:oracle` && ctr(o).image === `gcr.io/policing-apps/${svc}:oracle`, `${svc}: --image sets the container image`, [ctr(c).image, ctr(o).image]);
    const ing = c.metadata?.annotations?.["run.googleapis.com/ingress"];
    check(ing === (svc === "platform-web" ? "all" : "internal"), `${svc}: cloudrun ingress ${svc === "platform-web" ? "all" : "internal"}`, ing);
    check(!!c.spec?.template?.spec?.serviceAccountName, `${svc}: cloudrun serviceAccountName set`);
    if (svc === "platform-web") {
      const ta = c.spec?.template?.metadata?.annotations ?? {};
      check(!!ta["run.googleapis.com/network-interfaces"] && !!ta["run.googleapis.com/vpc-access-egress"], "platform-web: Direct VPC egress (network-interfaces + vpc-access-egress)", ta);
    }
    const ce = envMap(c), oe = envMap(o);
    const plainSecrets = (ctr(c).env ?? []).concat(ctr(o).env ?? []).filter((e) => SECRETISH.test(e.name) && e.value !== undefined && e.value !== "" && !/^(required|false|true)$/.test(e.value) && e.name !== "INTERNAL_CALLER_EMAILS");
    check(plainSecrets.length === 0, `${svc}: secret-like env only by reference`, plainSecrets.map((e) => e.name));
    if (NODE_APIS.includes(svc)) {
      check(!!ce.OTEL_EXPORTER_OTLP_ENDPOINT && ce.OTEL_SERVICE_NAME === svc, `${svc}: cloudrun OTEL_EXPORTER_OTLP_ENDPOINT + OTEL_SERVICE_NAME=${svc}`, [ce.OTEL_EXPORTER_OTLP_ENDPOINT, ce.OTEL_SERVICE_NAME]);
      let emails = null; try { emails = JSON.parse(ce.INTERNAL_CALLER_EMAILS); } catch { /* */ }
      check(ce.INTERNAL_CALLER_AUTH === "required" && emails && typeof emails === "object", `${svc}: cloudrun INTERNAL_CALLER_AUTH=required + INTERNAL_CALLER_EMAILS (JSON)`, [ce.INTERNAL_CALLER_AUTH, ce.INTERNAL_CALLER_EMAILS]);
      check(oe.EVENT_TRANSPORT === "kafka" && !!oe.KAFKA_BROKERS, `${svc}: onprem EVENT_TRANSPORT=kafka + KAFKA_BROKERS`, [oe.EVENT_TRANSPORT, oe.KAFKA_BROKERS]);
      check(!!oe.OTEL_EXPORTER_OTLP_ENDPOINT && oe.OTEL_SERVICE_NAME === svc, `${svc}: onprem OTEL env`);
    }
    check(!/run\.googleapis\.com\//.test(op), `${svc}: onprem render has no run.googleapis.com/* annotation`);
    // snapshot drift
    const sf = `${SNAP}/${svc}.yaml`;
    if (!existsSync(sf)) { red(`${svc}: snapshot ${sf} missing (operator prerequisite: scripts/adr006-p7/export-cloudrun-snapshots.sh)`); continue; }
    const snap = docsOf(readFileSync(sf, "utf8")).find((d) => d.kind === "Service");
    const a = fields(c), b = fields(snap);
    const diffs = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !(b[k] === "<redacted>" && a[k] !== undefined) && a[k] !== b[k]);
    const unlisted = diffs.filter((p) => { const hit = intended.find((x) => x.service === svc && x.path === p); if (hit) used.add(`${svc}|${p}`); return !hit; });
    check(unlisted.length === 0, `${svc}: cloudrun render matches the live snapshot except intended-diff entries (${diffs.length} intended)`, unlisted.map((p) => `${p}: live=${b[p] ?? "∅"} render=${a[p] ?? "∅"}`));
  }
  const stale = (Array.isArray(intended) ? intended : []).filter((x) => !used.has(`${x.service}|${x.path}`));
  check(stale.length === 0, "every intended-diff entry matches a real difference (no blanket entries)", stale);
  // mesh
  let mesh = [];
  try { const t = execFileSync("kubectl", ["kustomize", "deploy/manifests/overlays/onprem/mesh"], { cwd: ROOT, encoding: "utf8" }); writeFileSync(`${OUT}/mesh.yaml`, t); mesh = docsOf(t); }
  catch (e) { red(`onprem/mesh does not build: ${String(e.stderr ?? e.message).slice(0, 300)}`); }
  const pa = mesh.find((d) => d.kind === "PeerAuthentication");
  check(pa?.metadata?.namespace === "policing" && pa?.spec?.mtls?.mode === "STRICT", "mesh: PeerAuthentication mtls STRICT in namespace policing", pa);
  const NS = ["policing", "knative-serving", "istio-system", "observability"];
  const np = mesh.filter((d) => d.kind === "NetworkPolicy");
  const deny = np.find((d) => d.spec && Object.keys(d.spec.podSelector ?? {}).length === 0 && (d.spec.policyTypes ?? []).includes("Ingress"));
  check(!!deny, "mesh: NetworkPolicy with empty podSelector and policyTypes Ingress");
  const allowedNs = new Set(np.flatMap((d) => (d.spec?.ingress ?? []).flatMap((i) => (i.from ?? []).map((f) => f.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"]))).filter(Boolean));
  check(NS.every((n) => allowedNs.has(n)) && [...allowedNs].every((n) => NS.includes(n)), `mesh: NetworkPolicy admits exactly namespaces ${NS.join(", ")}`, [...allowedNs]);
  const ap = mesh.find((d) => d.kind === "AuthorizationPolicy");
  const apNs = new Set((ap?.spec?.rules ?? []).flatMap((r) => (r.from ?? []).flatMap((f) => f.source?.namespaces ?? [])));
  check(ap?.metadata?.namespace === "policing" && (ap.spec?.action ?? "ALLOW") === "ALLOW" && apNs.size > 0 && [...apNs].every((n) => NS.includes(n)), "mesh: AuthorizationPolicy allows only those namespaces", ap?.spec);
}
try { main(); } catch (e) { red(`check crashed: ${e?.stack ?? e}`); }
process.exit(failed());
