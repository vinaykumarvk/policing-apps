#!/usr/bin/env bash
# Agent-callable: the pinned, dockerised tools the oracles use, exactly as they use them.
#   bash tools.sh otelcol <config file name under deploy/otel-collector>
#   bash tools.sh kubeconform <dir of rendered YAML>
#   bash tools.sh actionlint
#   bash tools.sh disk
source "$(dirname "$0")/_lib.sh"
docker_ok >/dev/null || { echo "docker not running"; exit 1; }
case "${1:-}" in
  otelcol) otelcol_validate "${2:?config}" -e JAEGER_OTLP_ENDPOINT=jaeger:4317 -e GOOGLE_CLOUD_PROJECT=adr006-p7-oracle;;
  kubeconform) kubeconform_dir "$(cd "${2:?dir}" && pwd)";;
  actionlint) actionlint_repo;;
  disk) disk_guard 0;;
  *) echo "usage: tools.sh otelcol <cfg> | kubeconform <dir> | actionlint | disk"; exit 2;;
esac
