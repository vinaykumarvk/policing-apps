#!/usr/bin/env bash
# ADR-006 P7-06 operator prerequisite (read-only): export the live Cloud Run configuration of the 15 Phase 7 deployables
# as scrubbed snapshots for the manifest drift check. Output goes OUTSIDE the repository (it is public) and is never
# committed. Plain env values of secret-like names are replaced by <redacted>; status and server-managed metadata are
# dropped. Run under bash (not zsh).
#   bash scripts/adr006-p7/export-cloudrun-snapshots.sh [out dir]    default ~/.cache/adr006-p7/snapshots
set -euo pipefail
OUT="${1:-${ADR006_P7_SNAPSHOTS:-$HOME/.cache/adr006-p7/snapshots}}"
PROJECT=policing-apps; REGION=asia-southeast1
SERVICES=(platform-api dopams-api forensic-api social-media-api kavach-api case-fir-api entity-registry-api read-side-api
  kavach-analytics platform-web dopams-ui forensic-ui social-media-ui kavach-ui cctns-simulator)
mkdir -p "$OUT"; chmod 700 "$OUT"
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
for s in "${SERVICES[@]}"; do
  raw="$(gcloud run services describe "$s" --project "$PROJECT" --region "$REGION" --format export)"
  printf '%s' "$raw" | node -e '
    const YAML = require(require("path").join(process.argv[1], "node_modules/yaml"));
    const d = YAML.parse(require("fs").readFileSync(0, "utf8"));
    const SECRETISH = /SECRET|PASSWORD|PASSWD|PRIVATE|API_KEY|_KEY$|TOKEN|DATABASE_URL|DB_URL|CREDENTIAL/i;
    delete d.status;
    for (const k of ["uid", "resourceVersion", "generation", "creationTimestamp", "selfLink"]) delete d.metadata?.[k];
    for (const k of Object.keys(d.metadata?.annotations ?? {})) if (/^(serving\.knative\.dev\/(creator|lastModifier)|run\.googleapis\.com\/(operation-id|lastUpdatedTime))/.test(k)) delete d.metadata.annotations[k];
    for (const c of d.spec?.template?.spec?.containers ?? []) for (const e of c.env ?? []) {
      if (e.value !== undefined && (SECRETISH.test(e.name) || /:\/\/[^:\/@ ]+:[^@ ]+@/.test(String(e.value)))) e.value = "<redacted>";
    }
    process.stdout.write(YAML.stringify(d));
  ' "$ROOT" >"$OUT/$s.yaml"
  echo "exported $s"
done
if grep -rqE 'postgres(ql)?://[^:/@ ]+:[^@ ]{3,}@' "$OUT"; then echo "WARNING: a snapshot still holds a database password — do not use it" >&2; exit 1; fi
echo "snapshots in $OUT (never commit them)"
