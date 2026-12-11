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

**B-P5-06-1 resolved (2026-12-11, run 3):** the operator freed Docker's disk; the stack starts and every service is healthy.

## B-P5-06-2 (2026-12-11, P5-06): aggregate p5-02 RED on B-P5-04-1 — the oracle cannot go GREEN without the operator catalogue amendment

Escalation (`_rules.md`: an earlier phase's oracle is RED in the aggregate for a reason outside this phase's files; the
fix is a catalogue change, G-P5-001).

- `bash docs/spec/pipeline-adr006-p5/checks/p5-06.sh`, runs 3 and 4: the aggregate prints
  `RED  aggregate: p5-02 RED` / `RED  packages/api-integrations vitest (full suite)` (first run and retry).
- Cause, reproduced directly: `npm --workspace packages/api-integrations run test` →
  `FAIL src/__tests__/platform-catalogue.services.test.ts > ... repo-path origins exist on disk` /
  `AssertionError: read-models apps/platform-api/src/services/case-projection.ts: expected false to be true` /
  `Tests 1 failed | 63 passed (64)`. The catalogue still has
  `packages/api-integrations/src/platform-catalogue/services.json:206` `"refs": ["apps/platform-api/src/services/case-projection.ts"]`;
  P5-04 (D-P5-4) deleted that file, and `checks/p5-04.sh` requires it to be gone. This is exactly B-P5-04-1, unfixed.
- Run 4's only RED line is that aggregate entry (aggregate p5-01, p5-03, p5-04, p5-05 GREEN). Everything else in P5-06 is green in run 4: the static section (runbook, exit report, ADR row 5), the stack
  (every service healthy, both URLs printed, key never printed), the P2/P3 journey, Playwright, the P4 event journey and
  the whole entity journey (one person id across case-fir / dopams / social-media after two officer accepts, Case360 and
  Search from events, revert splits, no raw value in `entity_registry`, `read_side`, the three outboxes or 705
  `entity.observed.v1` messages, merges and reads audited), log scans, teardown. Run 3's one other RED (DOPAMS subject
  create 403) was fixed in this phase's files (`one-url-seed-user.cjs` grants dopams `INTELLIGENCE_ANALYST`).
- Fix (operator): the B-P5-04-1 amendment — drop the `refs` entry from the `read-models` origin in `services.json`
  (origin stays `repo-path apps/read-side-api`), `node scripts/check-platform-catalogue.mjs --write-lock 1.4.1`, and an
  oracle amendment if `catalogue.lock.json` is pinned. Then re-run `p5-06.sh`; no further P5-06 change is expected.
- State: the P5-06 files (stack, seed, injector, runbook, exit report, ADR note) are in the working tree, uncommitted,
  per `_rules.md` (a phase commits on GREEN).

## B-P5-06-3 (2026-12-11, P5-06): the frozen-catalogue guard reads operator amendment 1.4.1 as a phase edit — every oracle RED

Escalation (`_rules.md`: the oracle cannot go GREEN without breaking a constraint; the fix is an oracle change).

- B-P5-04-1 / B-P5-06-2 is fixed by `61d63b5` (catalogue amendment 1.4.1): `npm --workspace packages/api-integrations run test`
  → `Tests 64 passed (64)`.
- But `checks/_lib.sh:42,59-62` (`frozen_guard`) diffs `packages/api-integrations/src/platform-catalogue` against
  `BASE=adr006-p5-base` (`3a387e2`, `_lib.sh:10`). `61d63b5` changes `catalogue.lock.json` and `services.json` after the
  base, so every oracle prints
  `RED  platform catalogue files changed (G-P5-001): .../catalogue.lock.json` / `.../services.json`.
  Unlike `oracle.sha256` (`_lib.sh:49-54` accepts commits whose subject starts `adr006-p5 oracle amendment (operator):`),
  the catalogue guard has no exemption for operator catalogue amendments.
- `bash docs/spec/pipeline-adr006-p5/checks/p5-06.sh`, run 5 (2026-12-11 ~18:10–19:00): the guard is the **only** RED
  line. Everything else is GREEN: static section (runbook, exit report, ADR row 5), the stack (every service
  `running healthy`), P2/P3 journey, `Playwright one-URL journey green`, the P4 event journey, the whole entity journey
  (`6. ADR exit: one person id resolves across case-fir (CCTNS), dopams and social-media`, Case360 + Search from events,
  `after revert the dopams subject is its own entity again`, no raw value in `entity_registry`, `read_side`, 703 + 1 + 1
  outbox rows or 705 `entity.observed.v1` messages, merges and reads audited), log scans, `down script removed the stack`.
  Aggregate: p5-01..05 each `RED`, and each one's only RED line (first run and retry) is the same guard line.
- Fix (operator, oracle amendment): let `frozen_guard` accept catalogue changes made by commits whose subject starts
  `adr006-p5 catalogue amendment (operator):` (as `oracle.sha256` already does), or ignore the catalogue diff those
  commits introduce; then update `oracle.sha256` and re-run `p5-06.sh`. No further P5-06 change is expected.
- State: the P5-06 files (stack, seed, injector, runbook, exit report, ADR note) are in the working tree, uncommitted
  (a phase commits on GREEN).
