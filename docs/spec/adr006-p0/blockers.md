# ADR-006 Phase 0 blockers

## P0-06: oracle could not be executed from the agent session

**Status:** resolved 2026-12-08. The driver ran `checks/p0-06.sh` outside the agent session and it returned GREEN, including the aggregate re-runs of p0-01..p0-05 (log: `logs/P0-06-20261208-033912.log`). `manifest.json` now records P0-06 as `GREEN`.

**Original status:** escalated. The P0-06 work is committed in `634b2b7`. The phase gate had not been observed GREEN.

**Blocker:** `bash docs/spec/pipeline-adr006-p0/checks/p0-06.sh` returned `This command requires approval` on all 4 attempts. The oracle never ran, so no exit code was observed.

**Why this is escalated:** `prompts/_rules.md` says to escalate when "the oracle cannot go GREEN without breaking a constraint". Getting around the permission prompt would break the operator's own control, so the agent did not try.

**Evidence from parts of the oracle that could run:**

| Check | Command | Result |
|---|---|---|
| P0-06 assertions | `node docs/spec/pipeline-adr006-p0/checks/_assert.mjs p0-06` | All `ok`, 0 RED |
| P0-01..P0-05 assertions | `node docs/spec/pipeline-adr006-p0/checks/_assert.mjs p0-0N` (N = 1..5) | 0 RED each |
| Oracle integrity | `shasum -a 256 -c oracle.sha256` (in `checks/`) | All 8 files OK |
| api-integrations typecheck | `npm --workspace packages/api-integrations run -s typecheck` | OK |
| api-integrations tests | `npm --workspace packages/api-integrations run -s test` | 7 files, 60/60 passed |

**Not verified:** the shell-only parts of `p0-01.sh` to `p0-05.sh`:
- the reproducibility and determinism re-runs;
- the scope diff checks;
- the `oracle.sha256` history guard.

**State:** `docs/spec/adr006-p0/manifest.json` records P0-06 as `pending-driver-oracle`.

**To clear this blocker:**
1. Run `bash docs/spec/pipeline-adr006-p0/checks/p0-06.sh` or `./run.sh --execute` outside the agent, or allow the command in permissions.
2. If the result is GREEN, set the P0-06 verdict in `manifest.json` to `GREEN`.
3. If the result is RED, run `./run.sh --reset P0-06` and rerun the phase.
