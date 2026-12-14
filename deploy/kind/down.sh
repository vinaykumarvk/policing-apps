#!/usr/bin/env bash
# Tear down the kind proof (ADR-006 P7-07, D-P7-7): deletes kind cluster adr006-p7 (with it every namespace, volume and
# Secret, and its kubeconfig context), stops any kubectl port-forward against the cluster, and removes the dev.local
# application images deploy/kind/up.sh built. The download cache (istioctl, Knative release files) is kept.
set -uo pipefail
CLUSTER=adr006-p7
log() { echo "kind-down: $*" >&2; }
pkill -f "kubectl --context kind-$CLUSTER port-forward" >/dev/null 2>&1 || true
if command -v kind >/dev/null 2>&1 && kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  log "deleting kind cluster $CLUSTER"
  kind delete cluster --name "$CLUSTER" >&2 || { log "kind delete cluster failed"; exit 1; }
fi
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  imgs="$(docker image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
    | grep -E '^dev\.local/(platform-api|platform-web|dopams-api|entity-registry-api):' || true)"
  if [ -n "$imgs" ]; then
    log "removing the dev.local images"
    printf '%s\n' "$imgs" | xargs docker rmi >/dev/null 2>&1 || true
  fi
fi
if command -v kind >/dev/null 2>&1 && kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  log "cluster $CLUSTER still exists"; exit 1
fi
log "done"
