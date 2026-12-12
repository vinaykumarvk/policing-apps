#!/usr/bin/env bash
# Agent-callable: IQW (compliant-parser) test suites in python:3.12-slim on a snapshot of the working tree (tracked +
# untracked, not ignored): tests/ (pytest) and services/knowledge-intelligence-service/tests. Extra args go to the
# tests/ run, e.g. bash iqwtest.sh -k scope. requirements-dev.txt is installed when present.
source "$(dirname "$0")/_lib.sh"
VERBOSE=1 iqw_pytest "$@"; finish iqwtest
