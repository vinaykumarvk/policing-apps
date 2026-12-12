#!/usr/bin/env bash
# Agent-callable: Knowledge (Generic-RAG-app) suites. bash kbtest.sh <api|worker|web|typecheck|all> [extra args]
#   api       npm ci (when node_modules is missing) + vitest of apps/api and packages/api-core
#   worker    apps/worker pytest in python:3.12-slim on a snapshot of the working tree
#   web       vite build of apps/web
#   typecheck npm run typecheck (root script)
source "$(dirname "$0")/_lib.sh"
export VERBOSE=1; what="${1:-all}"; shift || true
case "$what" in api) kb_api "$@";; worker) kb_worker "$@";; web) kb_web;; typecheck) kb_typecheck;; all) kb_typecheck; kb_api; kb_worker; kb_web;; *) echo "usage: kbtest.sh <api|worker|web|typecheck|all>"; exit 2;; esac
finish "kbtest $what"
