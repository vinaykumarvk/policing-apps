// IMAGE_POLICY (LLD FR-006 §4.1, D-6.2; AC-006-4, AMB-08, UD-001). Validated at start-up: only "testing" or
// "restricted"; any other value — including an empty string — is fatal (never a silent fallback to testing).
// Unset → "testing" (env-contract default). Fixed for the process lifetime (a change needs a restart, no code change).
export type ImagePolicy = "testing" | "restricted";

export function parseImagePolicy(v: string | undefined): ImagePolicy {
  if (v === undefined) return "testing";
  if (v === "testing" || v === "restricted") return v;
  throw new Error("FATAL: IMAGE_POLICY must be testing or restricted");
}
