#!/usr/bin/env bash
# Agent-callable: build the service image and run tools/platform-conformance-kit against it with a throwaway Pub/Sub
# emulator, exactly as the oracle does. Prints the kit output.
#   bash kit.sh <iqw|knowledge> [--only CF-A,CF-B]
source "$(dirname "$0")/_lib.sh"
svc="${1:?iqw|knowledge}"; shift
only="$KIT_ALL"; [ "${1:-}" = "--only" ] && only="$2"
docker_ok && kit_install && pubsub_up || finish "kit $svc"
case "$svc" in iqw) build_iqw || finish "kit $svc"; MAN="$IQW_REPO/platform-conformance.yaml";;
  knowledge) build_kb || finish "kit $svc"; MAN="$KB_REPO/platform-conformance.yaml";; *) echo "usage"; exit 2;; esac
manifest_check "$svc" "$MAN"
kit_eval "kit against $svc ($only)" "$MAN" green "$only"
sed 's/^/    /' "$TMPD/kit.out"; tail -20 "$TMPD/kit.err" | sed 's/^/    stderr: /'
finish "kit $svc"
