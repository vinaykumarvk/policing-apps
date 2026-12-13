#!/usr/bin/env bash
# P7-06 Manifests (D-P7-6; contract section 6): Knative base per deployable, cloudrun and onprem overlays, the onprem
# mesh, the render script, drift against the operator's live snapshots. Oracle: render tests; _manifests_check.mjs over
# all 15 deployables (renders, required fields, snapshot drift vs intended-diff.yaml, mesh); kubeconform on every render.
source "$(dirname "$0")/_lib.sh"
echo "== P7-06 exit-criteria =="
oracle_guard; frozen_guard; secret_guard
SNAPSHOTS="${ADR006_P7_SNAPSHOTS:-$HOME/.cache/adr006-p7/snapshots}"
n="$(ls "$SNAPSHOTS"/*.yaml 2>/dev/null | wc -l | tr -d ' ')"
[ "$n" -ge "${#DEPLOYABLES[@]}" ] && grn "operator snapshots present ($n in $SNAPSHOTS)" || red "operator prerequisite: $n of ${#DEPLOYABLES[@]} snapshots in $SNAPSHOTS (run scripts/adr006-p7/export-cloudrun-snapshots.sh)"
[ -z "$(git ls-files 'deploy/manifests/snapshots/**' '**/*snapshot*.yaml')" ] && grn "no Cloud Run snapshot committed (the repository is public)" || red "Cloud Run snapshots committed: $(git ls-files 'deploy/manifests/snapshots/**' '**/*snapshot*.yaml' | head -3)"
hits="$(grep -rhoE 'postgres(ql)?://[^:/@ ]+:[^@ ]{3,}@' "$SNAPSHOTS" 2>/dev/null | head -1)"
[ -z "$hits" ] && grn "snapshots hold no database password" || red "a snapshot holds a database URL with a password (re-export with the scrubbing script)"
need_file scripts/render-manifests.mjs 300
ls scripts/__tests__/*render-manifests* >/dev/null 2>&1 && run "render script tests" node --test scripts/__tests__/*render-manifests* || red "no scripts/__tests__ test for render-manifests"
need_file deploy/manifests/intended-diff.yaml 10
R="$TMPD/rendered"
SNAPSHOTS="$SNAPSHOTS" node "$PIPE/checks/_manifests_check.mjs" "$R" >"$TMPD/m.out" 2>&1 && grn "manifests check: $(grep -c '^  ok' "$TMPD/m.out") ok" \
  || { red "manifests check"; grep RED "$TMPD/m.out" | head -25 | sed 's/^/       /'; }
docker_ok || finish P7-06
if [ -d "$R" ] && ls "$R"/*.yaml >/dev/null 2>&1; then
  if kubeconform_dir "$R" >"$TMPD/kc.out" 2>&1; then grn "kubeconform -strict on every render ($(tail -1 "$TMPD/kc.out"))"
  else red "kubeconform"; grep -vE '^Summary' "$TMPD/kc.out" | head -12 | sed 's/^/       /'; fi
else red "no renders to validate"; fi
finish P7-06
