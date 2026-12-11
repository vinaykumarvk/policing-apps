# ADR-006 Phase 5 — blockers and operator follow-ups

## B-P5-04-1 (2026-12-11, P5-04): catalogue origin ref names a file the plan deletes — operator catalogue amendment needed

Not blocking the P5-04 oracle (it does not run the api-integrations suite); needs an operator catalogue change, which a
phase session may not make (G-P5-001).

- Plan: `docs/spec/adr006-p5/phased-plan.yaml:45` (amendment 1.4.0) gives `read-models` the origin
  `repo-path apps/read-side-api, with refs apps/platform-api/src/services/case-projection.ts`, and
  `phased-plan.yaml:275` (D-P5-4) removes `services/case-projection.ts`. The P5-04 oracle requires the file to be gone
  (`checks/p5-04.sh`: `[ ! -e apps/platform-api/src/services/case-projection.ts ]`).
- Catalogue: `packages/api-integrations/src/platform-catalogue/services.json:206` still carries
  `"refs": ["apps/platform-api/src/services/case-projection.ts"]`.
- Effect: `packages/api-integrations/src/__tests__/platform-catalogue.services.test.ts:58` ("repo-path origins exist on
  disk") fails after P5-04:
  `AssertionError: read-models apps/platform-api/src/services/case-projection.ts: expected false to be true`
  (`npm --workspace packages/api-integrations run test` → 1 failed | 63 passed). `scripts/check-platform-catalogue.mjs`
  and the conformance checker are unaffected (refs are coverage hints there; the file is not a backend directory).
- Fix (operator, catalogue amendment 1.4.1): drop the `refs` entry from the `read-models` origin in `services.json`
  (origin stays `repo-path apps/read-side-api`), then `node scripts/check-platform-catalogue.mjs --write-lock 1.4.1`
  and an oracle amendment for `catalogue.lock.json` if the oracles pin it.

## B-P5-06-1 (2026-12-11, P5-06): Docker Desktop's disk is full — the oracle's stack cannot start

Environment, not code. Blocks the P5-06 oracle (and its aggregate re-runs); needs the operator.

- `bash docs/spec/pipeline-adr006-p5/checks/p5-06.sh`, run 1: `RED one-url-up.sh failed`; every UI container exits with
  `nginx: [emerg] mkdir() "/tmp/proxy_temp" failed (28: No space left on device)` (dopams-ui, forensic-ui,
  social-media-ui, kavach-ui), so `one-url-up.sh` dies with `stack not healthy`. The host volume has space
  (`df -h /`: 511 GiB free); the full disk is Docker Desktop's VM disk (images + build cache).
- A phase session may not run docker outside the oracle / one-url scripts (G-P5-003), so it cannot prune.
- Fix (operator): free Docker disk, e.g. `docker builder prune -f` and `docker image prune -f` (or raise the disk limit
  in Docker Desktop → Settings → Resources), then re-run the oracle.
- State at the time: the P5-06 stack files, `deploy-runbook.md`, a draft `exit-report.md` (run results pending) and the
  ADR row 5 note are in the working tree, uncommitted. The run's static section passed except the then-missing
  documents; the down script removed the stack (`ok down script removed the stack`).
- Run 2 (retry after run 1's teardown, 10:09): worse — `postgres initdb: could not create directory ".../pg_wal": No
  space left on device`, kafka `Error while writing meta.properties ... No space left on device`, every UI as before.
  Tearing down the stack does not free enough; only a Docker prune by the operator can.
