# ADR-006 Phase 6 pipeline: IQW and Knowledge join under the platform contracts

Plan: `docs/spec/adr006-p6/phased-plan.yaml` (operator decisions OD-1..4 of 2026-12-12; catalogue amendment 1.5.0).
Driver: `run.sh` (generic, unchanged). Each phase runs in one fresh agent session. The driver runs each phase's oracle
outside the model. All gates are `auto` (standing operator instruction). No phase deploys, pushes, touches a shared
database or creates a cloud resource. IQW (`$IQW_REPO`, default ~/compliant-parser) and Knowledge (`$KB_REPO`, default
~/Generic-RAG-app) change only on their work branches. The two production rollouts are the P6-09 runbooks, each run
later with its own operator approval (OD-4).

The kit contract the oracles test is `checks/kit-contract.md`.

| Phase | Name | Oracle | What GREEN proves |
|---|---|---|---|
| P6-01 | Conformance kit | `checks/p6-01.sh` | The kit package follows the contract: standalone, its own lockfile, schemas byte-identical to the catalogue with SOURCES.sha256, its own tests green. The vendor script is deterministic, its SHA256SUMS verify and it repairs a tampered copy. `_controls.sh all`: the kit passes the oracle's conformant control service (protobuf and JSON OTLP) and catches each of 23 single-rule violations on that rule's check only (`_kitcheck.mjs`). The real read-side-api verifier accepts the kit's tokens and rejects all 13 negatives. |
| P6-02 | Edge, launcher, roles, import | `checks/p6-02.sh` | The real platform-web image on the echo stub: `/iqw/` and `/knowledge/` UI mounts; `/api/iqw/` and `/api/knowledge/` answer 401 without a token, proxy with a Bearer or own cookie and rewrite the prefix; another audience's cookie gets 401; claims are stripped; nothing is routed without the host variables. The import scripts run against a migrated platform DB and source fixtures: the dry run writes nothing, apply grants exactly the expected roles, re-apply is idempotent, no user is created, no hash or URL is printed, literal URLs are refused. The platform-web and platform-api suites pass. |
| P6-03 | IQW sign-in | `checks/p6-03.sh` | Work-branch guards (base tag, main untouched, not pushed, pre-push hook, add-only migrations, deleted tests named, no secrets). HRMS, session, local JWT, bcrypt and credential routes are gone. PyJWKClient pins EdDSA and checks at+jwt. The migration drops password, nonce and support data. The UI has no login form and calls only /api/iqw/. pytest passes. The kit passes CF-TOKEN and CF-NO-LOCAL-LOGIN against the oracle-built image. |
| P6-04 | IQW scope, health, trace | `checks/p6-04.sh` | `_scope_scan.py iqw`: every route module that reads data, plus cases.py and senior_dashboard.py, uses scope.py. The station-node mapping and the node_path migration exist. The Zone_Officer test passes. OTel is wired in. The kit passes CF-SCOPE, CF-HEALTH and CF-TRACE (plus the P6-03 checks). |
| P6-05 | IQW events, KIS, CI | `checks/p6-05.sh` | Outbox, relay and audit are in place. KIS uses KIS_DATABASE_URL only. The vendored kit is byte-identical to a fresh vendor. ci.yml has the required steps. The **full kit (all 8 CF)** passes. |
| P6-06 | Knowledge sign-in | `checks/p6-06.sh` | The same guards. HS256, JWT_SECRET, auth and OIDC routes, the admin bootstrap and the default password are gone. createRemoteJWKSet pins EdDSA. The migration drops denylist, session and password data. The web app has base /knowledge/, calls /api/knowledge/ and has no login. Typecheck, vitest and the web build pass. The kit passes CF-TOKEN and CF-NO-LOCAL-LOGIN. |
| P6-07 | Knowledge split corpus, trace | `checks/p6-07.sh` | `_scope_scan.py knowledge`: every document or chunk query calls documentScopeClause. The corpus_class and node_path migration with its constraint exists. Clearance comes from roles. The trace runs from the API through the job to the worker. The kit passes CF-SCOPE, CF-HEALTH and CF-TRACE, with reference documents visible to every case. |
| P6-08 | Knowledge events, CI | `checks/p6-08.sh` | Outbox and audit run from both the API and the worker. The setup scripts are deleted. The vendored kit and ci.yml are correct. The **full kit (all 8 CF)** passes. |
| P6-09 | Exit | `checks/p6-09.sh` | Runbooks, exit report and the ADR row are in place. The one-URL stack runs both apps. `_journey6.mjs`: one sign-in opens /iqw/ and /knowledge/; a station officer's records all fall inside their scope, and the state officer sees strictly more; audit.event.v1 arrives with the journey's correlation id. The P2/P3, Playwright, P4 and P5 journeys pass. p6-01..08 are re-run, with one retry each, printed. |

Check-authoring gap: none. Every phase is `gate: auto` with a real oracle.

## Validation done at planning time (2026-12-13)

- **Oracle controls:** `_controls.sh all` was run against a scratch reference implementation of the contract, kept
  outside the repo. Result: GREEN in 4 minutes, 27 runs.
  - The conformant control passes with 85 ok, using both protobuf and JSON OTLP.
  - Every one of the 23 violations fails only its own check.
  - With `--only CF-TOKEN`, the CF-SCOPE violation is hidden, as intended.
- **The judge, `_kitcheck.mjs`, rejects:**
  - a kit that misses a violation;
  - a FAIL on an unrelated check;
  - a dropped case.
- **Read-side positive control:** with the reference kit, all 14 CF-TOKEN cases pass against the read-side-api image,
  which runs the real authz verifier.
  - This found a constraint: authz accepts a plain-http JWKS only in test or development and only on a single-label
    host. The contract therefore uses `kit_host: kit` with `--add-host=kit:host-gateway`.
- **`_manifest_check.py`** accepts a well-formed IQW sample and rejects a non-strict scope matrix and a Knowledge
  manifest without reference documents.
- **`iqwtest.sh`** runs IQW pytest in Docker: 515 tests at origin/main, 525 including KIS on the current local branch.

## Limits

- The IQW and Knowledge phases' kit runs, `_scope_scan.py` and `_journey6.mjs` cannot run before the services change.
  They were reviewed against the plan, not executed. A contract mismatch found at run time is fixed by an operator
  amendment.
- The Knowledge worker's trace continuation (API → ingestion_job → worker) is proven by tests and static wiring, not by
  the kit, because the kit's OTLP receiver sees only the API container.
- In-repo services (dopams, forensic, social-media, read-side, …) do not export OTLP spans yet. The read-side positive
  control is therefore limited to CF-TOKEN. That gap belongs to a later phase and is recorded in the exit report.

## Usage

Operator setup, already done for this run (see the commit that adds this pipeline):

```
git tag adr006-p6-base <pipeline commit>; git switch -c adr006-p6-run
# in each external repo: branch from origin/main, base tag, pre-push guard
git -C ~/compliant-parser switch -c adr006-p6-iqw origin/main && git -C ~/compliant-parser tag adr006-p6-base
git -C ~/Generic-RAG-app  switch -c adr006-p6-kb  origin/main && git -C ~/Generic-RAG-app  tag adr006-p6-base
```

Run:

```
CLAUDE_FLAGS="--permission-mode acceptEdits --settings docs/spec/pipeline-adr006-p6/agent-settings.json --add-dir $HOME/compliant-parser --add-dir $HOME/Generic-RAG-app" \
  ./docs/spec/pipeline-adr006-p6/run.sh --execute
./docs/spec/pipeline-adr006-p6/run.sh --status
```

Amend an oracle only in a commit whose subject starts `adr006-p6 oracle amendment (operator):` and that touches
docs/spec/ only.
