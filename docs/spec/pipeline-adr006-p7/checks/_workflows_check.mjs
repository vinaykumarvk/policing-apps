// Oracle-owned P7-08 check of the per-service workflows (p7-contract.md section 8).
//   node _workflows_check.mjs
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { check, red, failed } from "./_jaeger.mjs";

const ROOT = process.cwd();
const YAML = createRequire(`${ROOT}/package.json`)("yaml");
const W = `${ROOT}/.github/workflows`;
const ALL = ["platform-api", "dopams-api", "forensic-api", "social-media-api", "kavach-api", "case-fir-api", "entity-registry-api", "read-side-api",
  "kavach-analytics", "platform-web", "dopams-ui", "forensic-ui", "social-media-ui", "kavach-ui", "cctns-simulator"];
const load = (f) => { try { return YAML.parse(readFileSync(`${W}/${f}`, "utf8")); } catch (e) { red(`${f}: ${e.message}`); return null; } };
const on = (y) => y?.on ?? y?.true; // YAML 1.1 "on" → true in some parsers
const steps = (job) => (job?.steps ?? []).map((s) => `${s.uses ?? ""} ${s.run ?? ""} ${JSON.stringify(s.with ?? {})}`).join("\n");

function main() {
  check(!existsSync(`${W}/deploy-cloudrun.yml`), "deploy-cloudrun.yml (the asia-south1 decoy) is deleted");
  for (const f of readdirSync(W).filter((x) => /\.ya?ml$/.test(x))) check(!/asia-south1(?!\w)/.test(readFileSync(`${W}/${f}`, "utf8").replace(/asia-southeast1/g, "")), `${f}: no asia-south1`);
  const ci = load("_service-ci.yml"), cd = load("_service-cd.yml");
  const ciIn = on(ci)?.workflow_call?.inputs ?? {};
  check(!!on(ci)?.workflow_call && ["service", "dockerfile", "workspace"].every((k) => k in ciIn), "_service-ci.yml: workflow_call with inputs service, dockerfile, workspace", Object.keys(ciIn));
  const ciText = Object.values(ci?.jobs ?? {}).map(steps).join("\n");
  for (const [re, m] of [[/npm ci/, "npm ci"], [/typecheck/, "typecheck"], [/\btest\b/, "tests"], [/docker (buildx )?build|docker\/build-push-action/, "image build"], [/trivy/i, "Trivy"]])
    check(re.test(ciText), `_service-ci.yml runs ${m}`);
  check(!!on(cd)?.workflow_call, "_service-cd.yml: workflow_call");
  const stage = cd?.jobs?.stage, promote = cd?.jobs?.promote;
  const sText = steps(stage), pText = steps(promote);
  check(stage?.permissions?.["id-token"] === "write" && /google-github-actions\/auth/.test(sText) && /workload_identity_provider/.test(sText) && !/credentials_json/.test(sText), "stage: WIF auth (id-token: write, workload_identity_provider, no credentials_json)");
  check(/gcr\.io\/policing-apps\//.test(sText), "stage pushes to gcr.io/policing-apps/<service>");
  check(/render-manifests\.mjs[^\n]*--overlay[ =]cloudrun/.test(sText) && /gcloud run services replace/.test(sText) && /asia-southeast1/.test(sText), "stage: renders the cloudrun overlay and runs gcloud run services replace in asia-southeast1");
  check(/\btag\b/i.test(sText) && /sha/i.test(sText), "stage: tags the new revision with the commit sha (c<short sha>)");
  check(/\/health/.test(sText), "stage: probes /health on the tag URL");
  const needs = [].concat(promote?.needs ?? []);
  check(needs.includes("stage") && (promote?.environment === "production" || promote?.environment?.name === "production"), "promote: needs stage, environment production");
  check(/gcloud run services update-traffic/.test(pText) && /--to-(tags|revisions)/.test(pText) && /asia-southeast1/.test(pText), "promote: update-traffic --to-tags/--to-revisions in asia-southeast1");
  for (const svc of ALL) {
    const f = `svc-${svc}.yml`; const y = existsSync(`${W}/${f}`) ? load(f) : null;
    if (!check(!!y, `${f} exists`)) continue;
    const o = on(y) ?? {};
    const pr = o.pull_request?.paths ?? [], ps = o.push?.paths ?? [];
    check(pr.length > 0 && ps.length > 0 && [].concat(o.push?.branches ?? []).includes("main"), `${f}: pull_request + push to main, both with paths`);
    const src = svc === "kavach-analytics" ? "services/analytics/**" : `apps/${svc}/**`;
    const want = [src, `deploy/manifests/base/${svc}/**`, `deploy/manifests/overlays/cloudrun/${svc}/**`, `.github/workflows/${f}`];
    check(want.every((p) => pr.includes(p) && ps.includes(p)), `${f}: paths cover the source, its manifests and the workflow`, want.filter((p) => !pr.includes(p)));
    const pkg = svc === "kavach-analytics" ? null : JSON.parse(readFileSync(`${ROOT}/apps/${svc}/package.json`, "utf8"));
    const wsDeps = Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }).filter((d) => d.startsWith("@puda/"));
    for (const d of wsDeps) { const dir = `packages/${d.slice(6)}`; if (existsSync(`${ROOT}/${dir}`)) check(pr.includes(`${dir}/**`), `${f}: paths include ${dir}/** (imported ${d})`); }
    const jobs = Object.values(y.jobs ?? {});
    const ciJob = jobs.find((j) => /_service-ci\.yml/.test(j.uses ?? ""));
    const cdJob = Object.entries(y.jobs ?? {}).find(([, j]) => /_service-cd\.yml/.test(j.uses ?? ""));
    check(!!ciJob && ciJob.with?.service === svc, `${f}: calls _service-ci.yml with service ${svc}`);
    const ciName = Object.entries(y.jobs ?? {}).find(([, j]) => j === ciJob)?.[0];
    check(!!cdJob && [].concat(cdJob[1].needs ?? []).includes(ciName) && /push/.test(String(cdJob[1].if ?? "")) && /main/.test(String(cdJob[1].if ?? "")), `${f}: calls _service-cd.yml after CI, on push to main only`, cdJob?.[1]);
  }
}
try { main(); } catch (e) { red(`check crashed: ${e?.stack ?? e}`); }
process.exit(failed());
