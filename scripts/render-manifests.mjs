#!/usr/bin/env node
// ADR-006 D-P7-6 (p7-contract.md section 6): render one deployable's Knative Service for one environment.
//
//   node scripts/render-manifests.mjs --overlay <cloudrun|onprem> --service <deployable> [--image <ref>]
//
// Prints the rendered YAML to stdout. The only tool used is `kubectl kustomize` (so CI and the operator run the same
// thing). The overlay is deploy/manifests/overlays/<overlay>/<deployable>, built on deploy/manifests/base/<deployable>.
// --image replaces the base placeholder image "<deployable>" through kustomize `images` (name[:tag][@sha256:digest]);
// without it the placeholder is left as is. The repository is never modified: the image override is built from a
// throwaway kustomization in a temporary directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFESTS = join(ROOT, "deploy", "manifests");
export const OVERLAYS = ["cloudrun", "onprem"];
const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const USAGE = "usage: node scripts/render-manifests.mjs --overlay <cloudrun|onprem> --service <deployable> [--image <ref>]";

export class UsageError extends Error {}

/** Parses argv (without node and script). Throws UsageError on anything unexpected. */
export function parseArgs(argv) {
  const out = {};
  const keys = { "--overlay": "overlay", "--service": "service", "--image": "image" };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], v;
    const eq = a.indexOf("=");
    if (eq > 0) { v = a.slice(eq + 1); a = a.slice(0, eq); }
    if (a === "-h" || a === "--help") throw new UsageError(USAGE);
    const k = keys[a];
    if (!k) throw new UsageError(`unknown argument ${a}\n${USAGE}`);
    if (v === undefined) v = argv[++i];
    if (v === undefined || v === "") throw new UsageError(`${a} needs a value\n${USAGE}`);
    if (out[k] !== undefined) throw new UsageError(`${a} given twice`);
    out[k] = v;
  }
  if (!out.overlay || !out.service) throw new UsageError(USAGE);
  if (!OVERLAYS.includes(out.overlay)) throw new UsageError(`--overlay must be one of ${OVERLAYS.join(", ")} (got ${out.overlay})`);
  if (!NAME_RE.test(out.service)) throw new UsageError(`--service must be a deployable name (got ${out.service})`);
  return out;
}

/** Splits an image reference into kustomize `images` fields: { newName, newTag? , digest? }. */
export function parseImageRef(ref) {
  if (typeof ref !== "string" || !ref || /\s/.test(ref)) throw new UsageError(`--image must be an image reference (got ${JSON.stringify(ref)})`);
  let rest = ref, digest, tag;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new UsageError(`--image digest must be sha256:<64 hex> (got ${digest})`);
  }
  const slash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  if (colon > slash) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  // [host[:port]/]path: lower-case components separated by '/', the first one may carry a numeric port
  const nameOk = /^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]{1,5})?(\/[a-z0-9]+([._-]+[a-z0-9]+)*)*$/.test(rest);
  if (!nameOk || (tag !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag))) throw new UsageError(`--image is not a valid reference (got ${ref})`);
  return { newName: rest, ...(tag !== undefined ? { newTag: tag } : {}), ...(digest ? { digest } : {}) };
}

/** The overlay directory for one deployable; throws UsageError when it (or its base) does not exist. */
export function overlayDir(overlay, service, manifests = MANIFESTS) {
  const dir = join(manifests, "overlays", overlay, service);
  if (!existsSync(join(dir, "kustomization.yaml"))) throw new UsageError(`no ${overlay} overlay for ${service} (${relative(ROOT, dir)}/kustomization.yaml)`);
  if (!existsSync(join(manifests, "base", service, "kustomization.yaml"))) throw new UsageError(`no base for ${service}`);
  return dir;
}

/** Renders and returns the YAML. `kubectl` may be overridden (tests); it is always invoked as `<kubectl> kustomize <dir>`. */
export function render({ overlay, service, image, kubectl = process.env.KUBECTL || "kubectl", manifests = MANIFESTS }) {
  const dir = overlayDir(overlay, service, manifests);
  const kustomize = (d) => execFileSync(kubectl, ["kustomize", d], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  if (!image) return kustomize(dir);
  const img = parseImageRef(image);
  // realpath both sides: kustomize resolves symlinks (macOS /var -> /private/var) before following a relative resource
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), `render-${service}-`)));
  try {
    const lines = [
      "apiVersion: kustomize.config.k8s.io/v1beta1",
      "kind: Kustomization",
      "resources:",
      `  - ${JSON.stringify(relative(tmp, realpathSync(dir)))}`,
      "images:",
      `  - name: ${JSON.stringify(service)}`,
      `    newName: ${JSON.stringify(img.newName)}`,
      ...(img.newTag !== undefined ? [`    newTag: ${JSON.stringify(img.newTag)}`] : []),
      ...(img.digest ? [`    digest: ${JSON.stringify(img.digest)}`] : []),
    ];
    writeFileSync(join(tmp, "kustomization.yaml"), `${lines.join("\n")}\n`);
    return kustomize(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
    process.stdout.write(render(args));
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`render-manifests: ${e.message}\n`); process.exit(2); }
    process.stderr.write(`render-manifests: kubectl kustomize failed: ${String(e.stderr || e.message).trim()}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
