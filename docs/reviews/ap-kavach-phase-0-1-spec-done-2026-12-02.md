# AP KAVACH Phase 0+1 — specification lifecycle report

Date: 2026-12-02 · Branch: `feat/ap-kavach-foundations` (not pushed) · Path: **full** (`docs/spec/ap-kavach/process-classification.md`)

## Objective
Specify Phase 0+1 of the AP KAVACH remediation (16 FRs) to implementation grade, with independent gates, so the build can run phase by phase under an external harness.

## What exists now
| Stage | Artefact | Result |
|---|---|---|
| Requirements | `requirements.md` v1.9 | Gate A signed CONDITIONAL (4 attempts); §9/§9.1 resolve 36 acceptance ambiguities |
| Data model | `data-model/` (DDL ×7 incl. `schema-roles.sql`, `verify.sh`) | Gate B signed CONDITIONAL (3 attempts + operator decision); **verify.sh 233/233 on two clean runs**, incl. probes as runtime logins |
| Architecture | `architecture.md` | ADR-K1..K11 |
| Gap analysis | `gap-analysis.md`, `docs/tests/fixture-coverage.md` | 0 EXISTS / 12 PARTIAL / 31 MISSING / 7 CONFLICT / 2 UNTESTED |
| UX | `ux/handoff.md`, `ux/developer_handoff.json` | 17 screens; validator PASS; Telugu copy draft |
| Contracts | `contracts/` (10 files + `validate.py`) | Gate C signed CONDITIONAL (3 attempts + targeted re-checks); 105 ops, 120 codes, 165 env vars; validator PASS (also scans LLDs and code env usage) |
| LLDs | `lld/` — 16 FRs + test specs | all pass `validate.py`; FR-001 design proved in a throwaway copy (0 failed, 0 skipped) |
| Acceptance | `acceptance/` v1.1 | 294 black-box cases, every AC covered, no provisional cases |
| Phased plan | `phased-plan.yaml/.md` | 19 phases, all 294 cases assigned |
| Pipeline | `pipeline/` | dry-run only (exit 0); all checks RED today as expected |

## Gates and independent review
All gates were checked by fresh-context subagents without producer notes. Security-relevant defects found and fixed by gates include: AI sign-off status flips, type rename/re-flag, reused recommendations, TRUNCATE bypass, `set_config` scope escape, legacy approvals not bound to a signed output, shared HMAC keys letting any app forge launch/delegation tokens (→ Ed25519 signed only by platform-api), rank borrowing across postings, report re-approval impossible after a new version, and a gate function no runtime login could execute.

## Caveats
Open caveats and their discharge phases are in `manifest.json` (`caveats`, `gates.*.caveats`, `caveat_discharge_map` in the plan). Planning constraint PC-001 is met by a release hold (forensic-api not deployed from this branch until P06 passes).

## Pre-production blockers
- PPB-001: Telugu names without cue words may reach the cloud LLM unmasked — accepted only while data is synthetic.

## Operator inputs needed (before the phases that use them)
LLM API key; question sets, document corpus, 10 test images, alternate-schema fixture; image and presentation reviewers; AMB-10 VMs, TLS certificate, LUKS2 data disk; Ed25519 signing key; demo users' TOTP enrolment; maintenance window for the token switch (IQW); AP emblem; Telugu native review; NCRB 2022 share confirmation; org-unit mapping review. Defaults the operator may override: AMB-10 (VM), AMB-12 (rehearsal pass mark), AMB-20 (disk encryption).

## Verification gaps
- No application code has been written; every acceptance case is unexecuted.
- Model learnability and forecast thresholds rest on the LLD author's simulations, not on runs in the repo.
- Pipeline checks P14-X3 and P19-X3 confirm records exist, not their quality (human gates).
- The IQW repo (`~/compliant-parser`, branch `fix/platform-sso-identity`) is not yet moved to EdDSA; P05 schedules it as an operator-run step.

## Next step
Operator's call: run `docs/spec/ap-kavach/pipeline/run.sh --execute` on a sandbox branch (refuses `main`), starting at P01.
