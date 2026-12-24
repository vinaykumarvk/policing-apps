// Tests for scripts/render-manifests.mjs (ADR-006 D-P7-6; p7-contract.md section 6). They render through the real
// `kubectl kustomize`, as CI and the operator do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { MANIFESTS, ROOT, UsageError, overlayDir, parseArgs, parseImageRef, render } from "../render-manifests.mjs";

const YAML = createRequire(join(ROOT, "package.json"))("yaml");
const SCRIPT = join(ROOT, "scripts", "render-manifests.mjs");
const DIGEST = `sha256:${"a".repeat(64)}`;
const SECRETISH = /SECRET|PASSWORD|PASSWD|PRIVATE|API_KEY|_KEY$|TOKEN|DATABASE_URL|DB_URL|CREDENTIAL/i;
const NODE_APIS = ["platform-api", "dopams-api", "forensic-api", "social-media-api", "kavach-api", "case-fir-api", "entity-registry-api", "read-side-api"];
const DEPLOYABLES = [...NODE_APIS, "kavach-analytics", "platform-web", "dopams-ui", "forensic-ui", "social-media-ui", "kavach-ui", "cctns-simulator", "raise112-api", "raise112-ui", "raise112-simulator"]; // raise112-api: no events or internal callers yet

const ksvc = (text) => YAML.parseAllDocuments(text).map((d) => d.toJS()).find((d) => d?.kind === "Service" && d.apiVersion === "serving.knative.dev/v1");
const ctr = (s) => s.spec.template.spec.containers[0];
const env = (s) => Object.fromEntries((ctr(s).env ?? []).map((e) => [e.name, e]));
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

test("parseArgs: overlay and service required, image optional, both --k v and --k=v forms", () => {
  assert.deepEqual(parseArgs(["--overlay", "cloudrun", "--service", "dopams-api"]), { overlay: "cloudrun", service: "dopams-api" });
  assert.deepEqual(parseArgs(["--overlay=onprem", "--service=dopams-api", "--image=x/y:1"]), { overlay: "onprem", service: "dopams-api", image: "x/y:1" });
  for (const bad of [[], ["--overlay", "cloudrun"], ["--service", "dopams-api"], ["--overlay", "gke", "--service", "dopams-api"],
    ["--overlay", "cloudrun", "--service", "../etc"], ["--overlay", "cloudrun", "--service", "dopams-api", "--extra", "1"],
    ["--overlay", "cloudrun", "--overlay", "onprem", "--service", "dopams-api"], ["--overlay", "cloudrun", "--service"]]) {
    assert.throws(() => parseArgs(bad), UsageError, JSON.stringify(bad));
  }
});

test("parseImageRef: name, tag, digest and registry ports", () => {
  assert.deepEqual(parseImageRef("gcr.io/policing-apps/dopams-api"), { newName: "gcr.io/policing-apps/dopams-api" });
  assert.deepEqual(parseImageRef("gcr.io/policing-apps/dopams-api:c1a2b3c"), { newName: "gcr.io/policing-apps/dopams-api", newTag: "c1a2b3c" });
  assert.deepEqual(parseImageRef(`gcr.io/policing-apps/dopams-api@${DIGEST}`), { newName: "gcr.io/policing-apps/dopams-api", digest: DIGEST });
  assert.deepEqual(parseImageRef(`localhost:5000/dopams-api:v1@${DIGEST}`), { newName: "localhost:5000/dopams-api", newTag: "v1", digest: DIGEST });
  assert.deepEqual(parseImageRef("localhost:5000/dopams-api"), { newName: "localhost:5000/dopams-api" });
  for (const bad of ["", "a b", "x@sha256:short", "x@md5:" + "a".repeat(32), ":tag", "x:bad/tag"]) assert.throws(() => parseImageRef(bad), UsageError, bad);
});

test("overlayDir: unknown deployable is a usage error", () => {
  assert.throws(() => overlayDir("cloudrun", "no-such-service"), UsageError);
  assert.ok(overlayDir("onprem", "dopams-api").endsWith(join("overlays", "onprem", "dopams-api")));
});

test("every deployable has a base and both overlays; renders hold exactly one Knative Service with the placeholder image", () => {
  const bases = readdirSync(join(MANIFESTS, "base")).sort();
  assert.deepEqual(bases, [...DEPLOYABLES].sort());
  for (const svc of DEPLOYABLES) {
    for (const overlay of ["cloudrun", "onprem"]) {
      const docs = YAML.parseAllDocuments(render({ overlay, service: svc })).map((d) => d.toJS()).filter(Boolean);
      assert.equal(docs.length, 1, `${overlay}/${svc}: one document`);
      const s = docs[0];
      assert.equal(s.apiVersion, "serving.knative.dev/v1");
      assert.equal(s.metadata.name, svc);
      assert.equal(ctr(s).image, svc, `${overlay}/${svc}: placeholder image without --image`);
      for (const e of ctr(s).env ?? []) {
        if (SECRETISH.test(e.name) && e.name !== "INTERNAL_CALLER_EMAILS" && !/^(required|true|false)$/.test(String(e.value))) {
          assert.ok(e.valueFrom?.secretKeyRef?.name && e.value === undefined, `${overlay}/${svc}: ${e.name} only by reference`);
        }
      }
    }
  }
});

test("--image replaces the image by tag or digest, without touching the repository", () => {
  const byTag = ksvc(render({ overlay: "cloudrun", service: "dopams-api", image: "gcr.io/policing-apps/dopams-api:c0ffee1" }));
  assert.equal(ctr(byTag).image, "gcr.io/policing-apps/dopams-api:c0ffee1");
  const byDigest = ksvc(render({ overlay: "onprem", service: "dopams-api", image: `gcr.io/policing-apps/dopams-api@${DIGEST}` }));
  assert.equal(ctr(byDigest).image, `gcr.io/policing-apps/dopams-api@${DIGEST}`);
  assert.equal(spawnSync("git", ["status", "--porcelain", "deploy/manifests"], { cwd: ROOT, encoding: "utf8" }).stdout.includes("kustomization.yaml.tmp"), false);
});

test("cloudrun render: ingress, service account, Cloud Run env contract, no base HTTP probes", () => {
  for (const svc of DEPLOYABLES) {
    const s = ksvc(render({ overlay: "cloudrun", service: svc }));
    assert.equal(s.metadata.annotations["run.googleapis.com/ingress"], svc === "platform-web" ? "all" : "internal", svc);
    assert.equal(s.metadata.labels["cloud.googleapis.com/location"], "asia-southeast1", svc);
    assert.ok(s.spec.template.spec.serviceAccountName, svc);
    assert.equal(ctr(s).livenessProbe, undefined, svc);
    assert.equal(ctr(s).readinessProbe, undefined, svc);
    if (NODE_APIS.includes(svc)) {
      const e = env(s);
      assert.equal(e.OTEL_SERVICE_NAME.value, svc);
      assert.match(e.OTEL_EXPORTER_OTLP_ENDPOINT.value, /^https:\/\//);
      assert.equal(e.INTERNAL_CALLER_AUTH.value, "required");
      assert.equal(typeof JSON.parse(e.INTERNAL_CALLER_EMAILS.value), "object");
      assert.match(e.INTERNAL_CALLER_AUDIENCE.value, /^https:\/\/.+\.run\.app$/);
      assert.equal(e.EVENT_TRANSPORT.value, "pubsub");
    }
  }
  const web = ksvc(render({ overlay: "cloudrun", service: "platform-web" })).spec.template.metadata.annotations;
  assert.ok(web["run.googleapis.com/network-interfaces"] && web["run.googleapis.com/vpc-access-egress"]);
});

test("cloudrun INTERNAL_CALLER_EMAILS lists exactly the callers.json callers of each service", async () => {
  const callers = (await import("node:fs")).readFileSync(join(MANIFESTS, "callers.json"), "utf8");
  const { edges, service_accounts: sa } = JSON.parse(callers);
  for (const svc of NODE_APIS) {
    const emails = JSON.parse(env(ksvc(render({ overlay: "cloudrun", service: svc }))).INTERNAL_CALLER_EMAILS.value);
    const want = [...new Set(edges.filter((x) => x.to === svc).map((x) => x.from))].sort();
    assert.deepEqual(Object.keys(emails).sort(), want, svc);
    for (const [from, email] of Object.entries(emails)) assert.equal(email, `${sa[from]}@policing-apps.iam.gserviceaccount.com`, `${svc} <- ${from}`);
  }
});

test("onprem render: namespace policing, Kafka, collector, no Cloud Run annotation; APIs keep /health and /ready probes", () => {
  for (const svc of DEPLOYABLES) {
    const text = render({ overlay: "onprem", service: svc });
    assert.doesNotMatch(text, /run\.googleapis\.com\//, svc);
    const s = ksvc(text);
    assert.equal(s.metadata.namespace, "policing", svc);
    assert.equal(s.metadata.labels?.["networking.knative.dev/visibility"], svc === "platform-web" ? undefined : "cluster-local", svc);
    for (const e of ctr(s).env ?? []) if (e.valueFrom) assert.equal(e.valueFrom.secretKeyRef.key, "value", `${svc}: ${e.name}`);
    if (NODE_APIS.includes(svc)) {
      const e = env(s);
      assert.equal(e.EVENT_TRANSPORT.value, "kafka");
      assert.ok(e.KAFKA_BROKERS.value);
      assert.equal(e.OTEL_SERVICE_NAME.value, svc);
      assert.equal(ctr(s).livenessProbe.httpGet.path, "/health");
      assert.equal(ctr(s).readinessProbe.httpGet.path, "/ready");
    }
  }
});

test("onprem mesh builds: PeerAuthentication STRICT, default-deny NetworkPolicy, namespace AuthorizationPolicy", () => {
  const r = spawnSync(process.env.KUBECTL || "kubectl", ["kustomize", join(MANIFESTS, "overlays", "onprem", "mesh")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = YAML.parseAllDocuments(r.stdout).map((d) => d.toJS());
  assert.equal(docs.find((d) => d.kind === "PeerAuthentication").spec.mtls.mode, "STRICT");
  assert.ok(docs.some((d) => d.kind === "NetworkPolicy" && Object.keys(d.spec.podSelector).length === 0 && !d.spec.ingress));
  assert.ok(docs.some((d) => d.kind === "AuthorizationPolicy" && d.metadata.namespace === "policing"));
});

test("CLI: prints YAML on stdout, exit 2 with usage on bad arguments", () => {
  const ok = cli("--overlay", "cloudrun", "--service", "platform-web", "--image", "gcr.io/policing-apps/platform-web:t1");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ctr(ksvc(ok.stdout)).image, "gcr.io/policing-apps/platform-web:t1");
  const bad = cli("--overlay", "cloudrun");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage:/);
  const missing = cli("--overlay", "cloudrun", "--service", "no-such-service");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no cloudrun overlay/);
  assert.ok(existsSync(SCRIPT));
});
