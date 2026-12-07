# AP KAVACH Phase 0+1 — lifecycle done report (2026-12-05)

Branch `feat/ap-kavach-p01` (updated 2026-12-05 after the real-gateway evaluations). Nothing pushed, no PR, nothing merged to `main`.

**Verdict: build complete, not release-ready.** All 19 phases are approved. P13, P14 and P17 were approved on 2026-12-05 after real-gateway runs with Gemini 3.1 Pro on manufactured synthetic test sets (§4a). Release still needs the latency and stability blockers closed, a human image review, the demo VM, the rehearsals and the items in §8.

## 1. Path and rationale

- **Path:** `full` (feature-life-cycle v8). Greenfield modules (kavach-api, kavach-ui, cctns-simulator, analytics), data-sensitive policing data, and audited traceability to the AP KAVACH RFP.
- **Spec zone:**
  - Gates A, B and C signed off CONDITIONAL (`docs/reviews/ap-kavach-phase-0-1-spec-done-2026-12-02.md`).
  - Requirements v1.10, acceptance cases v1.5 (295).
- **Execution:**
  - `phased-planner` → `plan-to-pipeline` produced 19 phases.
  - Each phase was built by a fresh executor agent in an isolated worktree.
  - The conductor re-ran each phase's external check (`docs/spec/ap-kavach/pipeline/checks/pNN.sh`) on the merged tree before merging.
  - Phases marked `gate: human` were approved by the operator.
  - `run.sh --execute` was never used.

## 2. Objective

Deliver Phase 0+1 of AP KAVACH on the policing-apps monorepo:
- the CCTNS data plane (simulator, connector, enrichment);
- natural-language and hybrid query;
- image analysis;
- crime analytics, maps, alerts and dashboards;
- patrol recommendations;
- the evaluation harness;
- a universal AI sign-off gate, including the legacy DOPAMS, Forensic and Social Media approval paths;
- platform identity hardening;
- the AP hierarchy and Telugu i18n;
- a single-host demo bundle.

## 3. Phases and results

| Phase | Scope | Gate | Result |
|---|---|---|---|
| P01 | Green test baseline (FR-001) | human, approved | done |
| P02 | Gate DDL + DB role split (FR-012 001/003, FR-015 WP-6) | human, approved | done |
| P03 | CCTNS simulator (FR-002/003) | auto | done (signal strengthened, fresh holdout) |
| P04 | Telugu i18n infrastructure (FR-016 pt 1) | auto | done |
| P05 | Platform identity R1: EdDSA tokens, MFA-only (FR-015 WP-1..4) | human, approved | done |
| P06 | Forensic publish step-up (FR-015 WP-5) | auto | done |
| P07 | AP hierarchy, postings, scoping (FR-008) | human, approved | done |
| P08 | LLM gateway, PII masker, embed/vision | auto | done |
| P09 | kavach-api / kavach-ui shell, SSO, roles | auto | done |
| P10 | CCTNS connector, Kafka, enrichment (FR-009) | auto | done |
| P11 | AI sign-off gate core + queue (FR-012) | auto | done |
| P12 | Legacy gate: migration 002 + wrappers (FR-012-legacy) | human, approved 2026-12-04 | done; p12.sh 34/34 |
| P13 | NL query over CCTNS (FR-004) | human, approved 2026-12-05 | done; SEALED 50/50; NFR-1 latency → RB-P13 |
| P14 | Hybrid answers + image analysis (FR-005/006) | human, approved 2026-12-05 | done; MIXED 10/10, 9/10, 8/10 across runs; images 0 errors (agent review) → RB-P14 |
| P15 | Crime pattern analytics (FR-010) | auto | done |
| P16 | Crime map, alerts, dashboards (FR-011) | human, approved | done; OSM boundaries |
| P17 | Evaluation harness, UAT, CI model gate (FR-013) | human, approved 2026-12-05 | done; recorded runs made; failing MIXED run correctly rejected → RB-P17-STABILITY |
| P18 | Patrol + resource recommendations (FR-014) | auto | done; p18.sh 16/16 |
| P19 | Demo bundle + security release R3 (FR-007, FR-015 WP-7..10) | human, approved 2026-12-05 | done; p19.sh 33 ok / 11 RED, all operator-only |

Per-phase evidence (built code with path:line, check log directories, security reviews): `docs/reviews/ap-kavach-P01-evidence.md` … `ap-kavach-P19-evidence.md`.

## 4. Final independent check (P19, merged tree)

`CHECK_FULL=1 bash docs/spec/ap-kavach/pipeline/checks/p19.sh` re-runs every global gate and each phase check P01–P18 on a fresh test environment.

- **Passed (33):**
  - Published ports (only 443/80, TLS 1.3 only on 443) and Timescale Apache-only.
  - Compose lint.
  - trustProxy configured in all four APIs.
  - TG-CONTRACTS/ENV-CLOSURE, TG-DATA-MODEL (verify.sh 238/0), TG-ERROR-CLOSURE and TG-LICENCE (npm + pip).
  - Re-runs of P02–P05, P07, P08, P10–P12, P15, P16 and P18.
  - Re-runs of P01 and P06 after the count-race fix (AM-FLAKY-COUNTS). The NL-scope and sign-off tests then passed 3/3 consecutive runs.
- **RED (11), all needing operator inputs:**
  - X3 rehearsal records, X4 TLS probe on the VM, X5 LUKS2 on the VM.
  - The kavach-api TC-004-58 test and the P09 kavach-api tests need `sealed.v1.json`.
  - P13 (sealed set, NFR-1 perf with the real gateway), P14 (mixed set, corpus, images, image review) and P17 (recorded SEALED + MIXED runs).
- **P13 environment drop-out:** P13's test databases became unreachable partway through the full run. On a fresh re-run, P13 was down to its operator items only.
- **Domain baselines in the full regression:**
  - dopams, forensic and social-media test suites all passed;
  - kavach-api 1379/1380 (the one failure is TC-004-58, which needs the sealed set);
  - a11y 50/50.

## 4a. Real-gateway evaluation (2026-12-05, Gemini 3.1 Pro)

The operator has no test material or key of their own, so:
- the test material was manufactured (`docs/reviews/ap-kavach-evalsets-evidence.md`):
  - SEALED: 50 items, 18 in Telugu;
  - MIXED: 10 items;
  - a corpus of 11 public PDFs;
  - 10 synthetic images;
- the key came from the operator-designated `.env`, in the shell environment only. A scan of every check log and review found no copy of it.

The model was `gemini-3.1-pro-preview` (thinking level low) with `gemini-embedding-001`. Each run used a throwaway evaluation environment (`checks/lib/eval-env.sh`) and synthetic data only. No prompt or code was tuned against SEALED or MIXED.

| Measure | Result | Target |
|---|---|---|
| SEALED accuracy | 50/50 | ≥ 45/50 |
| MIXED | 10/10, 9/10, 8/10 (three runs) | 10/10 |
| Route accuracy, 65 questions | 98.5–100 % | ≥ 90 % |
| SQL p95, 10 users | 13.0 / 19.5 / 22.1 s | ≤ 15 s |
| Hybrid DOCS/BOTH p95 | 28.3–30.0 s | ≤ 25 s |
| Image p95 | 6.2–7.1 s | ≤ 25 s |
| Pipeline p95 with a stub model | 1.3–2.5 s | — |
| IMAGES10 factual errors | 0 | 0 |

- **MIXED failures:** each failure is an answer that cites none of the 6 retrieved passages (M-04 twice, M-06 once).
- **Latency:** nearly all of it is the two Gemini calls (NL-to-SQL 4–16 s, rationale 4–7 s). About 1 in 50 requests got a Gemini 503 under load.
- **The IMAGES10 review is an agent review, not a human one.** The operator authorised it. Whether the img08 separator counts as an error was a judgement call.
- **Fixes found during this work:**
  - PDF ingest now strips NUL and control characters (3 of the 11 PDFs had failed with error 22021);
  - the Gemini adapter (key in a header, thinkingConfig, multi-part output);
  - the P17 check gives each step its own log ID.
- **Act PDFs:** the BNSS 2023 and NDPS 1985 PDFs now carry original commentary, citing s.52(1)(q)(ii). Whether that is enough is a legal call.

## 5. Gates, reviews and security

- **Independent security reviews:** P05, P06, P11, P12, P14, P16 and P19. Every review fix shipped with tests.
- **P12 review found a HIGH issue, now fixed:** an officer could approve their own request after its output expired (R1). Five more items were fixed (R2–R6).
- **Operator decisions recorded as amendments** in the LLDs, `phased-plan.yaml` (`amendments:`) and `manifest.json`. Key ones:
  - AM-012-L1/L2 (P12);
  - AM-P05-M2 (cookie-only domain sessions);
  - AM-P07-NL (hierarchy-scoped NL query/search);
  - AM-P16-BOUNDARY (OSM ODbL boundaries);
  - AM-P12-TRUSTPROXY;
  - AM-007-1..4 and the P19 gate decisions.
- **Conductor harness and contract fixes, each recorded as an amendment:**
  - AM-P19-E1 (ENV-TRUST_PROXY);
  - AM-P19-E4 (reason codes and the crime-head data dictionary in the error-code check);
  - AM-P19-E10 (fresh test environment per phase re-run);
  - AM-FLAKY-COUNTS;
  - AM-FLAKY-TC044 (idempotency race).

## 6. Traceability

- The requirement → LLD → acceptance → test chain is maintained in `docs/spec/ap-kavach/` (requirements v1.10, LLDs, `acceptance/acceptance-cases.yaml`, `contracts/testing-contract.yaml`).
- `contracts/validate.py` passes all closure checks: operations ↔ auth rows ↔ error codes ↔ state machines ↔ env vars.
- `manifest.json` records phase runs, 22 caveats with discharge state, release and pre-production blockers, and accepted risks.

## 7. Caveats

- **Resolved:**
  - CAV-B05/B08, CAV-C03a/b/c, CAV-C05;
  - CAV-P02-D (raising audit triggers);
  - CAV-P05-M2 (cookie-only sessions, P12);
  - AM-P02-B (ai_output_use hidden from runtime logins);
  - AM-P07-NL;
  - the TC-044 race;
  - gaps C-06 and X-05.
- **Accepted (operator):**
  - AR-P12-1: pasted LLM text in a report is undetectable;
  - AR-P12-2: an output can be pre-consumed by a pg_temp trigger, which needs runtime SQL access;
  - AR-P12-3: 403 instead of 404 for out-of-scope IDs;
  - UD-001: cloud LLM image tests, revisit before production.
- **Deferred to pre-production (blockers):**
  - PPB-001: CLOSED 2026-12-06 at the operator gate. Masker v4 verified (P08 green, SEALED 49/50, MIXED 7/7/6 vs old masker 9/9/7/8); residual risks accepted (AM-PPB001-4: ambiguous Telugu words typed alone, lower-case Latin names outside the gazetteer, English words as names, lone Telugu given name in documents, hand-written word lists). The MIXED citation drop moves to RB-P17-STABILITY.
  - PPB-002: in-memory deny-list and rate limiter in kavach-api; needs a shared store before running more than one replica.  CLOSED 2026-12-06 (see manifest closure note).
  - PPB-003: domain apps still accept Bearer session tokens.  CLOSED 2026-12-06 (see manifest closure note).
  - PPB-004: `/reports/generate/pdf` has no gate, role check or audit.  CLOSED 2026-12-06 (see manifest closure note).
  - PPB-005: social-media `AUTO_ACCEPTED` classifications create alerts without sign-off.  CLOSED 2026-12-06 (see manifest closure note).
  - PPB-006: kavach-api sign-in returns 200 instead of 429 when rate-limited.  CLOSED 2026-12-06: 429 RATE_LIMITED now returned (test added).
  - PPB-007: legacy dopams/social-media LLM providers defaulted to the retired gemini-2.0-flash and social-media put the Gemini key in the URL; F-NARC-LLM narcotics test made outbound LLM calls.  CLOSED 2026-12-06 (see manifest closure note).

## 8. Remaining operator work (release)

1. ~~RB-P13 / RB-P14 latency (NFR-1)~~ **CLOSED 2026-12-07:** before the fixes, SQL p95 was 13–22 s against the 15 s target and hybrid p95 was 28–30 s against 25 s. After the parallel hybrid finish (AM-NFR1-PAR, speculation off) and hedged LLM requests (AM-NFR1-HEDGE), the 2026-12-07 conductor run on Gemini 3.1 Pro gave hybrid p95 21.2 s and 22.4 s (**met**), SQL p95 11.7 s and 18.9 s (**met in 1 of 2 runs**), no timeouts, SEALED 50/50 and MIXED 10/10 twice. The SQL part stays open: a SQL question makes three Gemini calls in a row (median 12–13 s), so its p95 depends on provider tail latency. It needs an operator decision on the target or the model. A second 2026-12-07 run added rows-first answers for SQL questions (AM-NFR1-ROWSFIRST, behind `KAVACH_ROWS_FIRST`, off by default, proposed): rows-ready p95 7.9 s and 8.3 s with it on; 12.6 s and 13.2 s SQL p95 with it off in the same window; hybrid 17.1–19.8 s; SEALED 50/50 and MIXED 10/10. The operator adopted it on 2026-12-07 (NFR-1 v3, acceptance v1.6, demo deployment sets `KAVACH_ROWS_FIRST=true`). **The NFR-1 latency part of RB-P13 / RB-P14 was marked CLOSED, then REOPENED by the final regression (below).** Remaining risk: slow Gemini days (full-answer SQL p95 up to 20.7 s, reported but not gated), and sticky routing would be needed for more than one API replica.
2. **RB-P17-STABILITY:** MIXED must score 10/10 in 3 consecutive recorded runs. The missed citations should be fixed without tuning on the held-out sets. **CLOSED 2026-12-06 (operator gate):** AM-RBP17 (grouped citation parsing, DOCS_ANSWER@2, one re-ask safety net), built on a separate dev set; independent runs SEALED 50/50, MIXED 10/10 ×3, route accuracy 100 %, re-ask fired 0 times. TC-005-08 rule change accepted.
3. **RB-P14:** a human re-review of IMAGES10; a legal confirmation of the Act-PDF commentary; the ground-truth doubts in the image review (img06, img08, img09); a native Telugu review of the manufactured sets.
4. **Demo VM (P19 X3/X4/X5)** — the full list is in `deploy/kavach-demo/RELEASE-CHECKLIST.md` §G:
   - set up the VM (AMB-10), LUKS2 data disk, Docker, TLS certificate;
   - run `gen-env.sh` and `install.sh --with-alt` (the first install builds MinIO from source and needs github.com);
   - run `health-report.sh`, `check-disk-encryption.sh` and `testssl.sh`;
   - run `p19.sh` with `P19_DEMO_HOST` and `P19_ON_DEMO_VM=1`;
   - create the rehearsal analyst with TOTP;
   - do two REHEARSAL dry runs within 48 h plus the ALT_SCHEMA run, with reviewer scores;
   - commit the generated reports and CSVs.
5. **RB-P16:** Survey of India depiction check of the OSM boundaries (AMB-28) and the manual keyboard + screen-reader pass.
6. **Release R2/R3 runbooks:**
   - P12 §10: switch the apps to runtime logins and `GRANT ai_signoff_runtime` before migration 002; pause approvals; deploy 002 together with the wrappers; rollback is operator-only `DROP TRIGGER trg_gate`;
   - set `TRUST_PROXY` to the nginx address.
7. **Other inputs:**
   - Ed25519 signing key, demo users' TOTP enrolment, IQW token-switch maintenance window;
   - AP emblem;
   - Telugu native review;
   - NCRB 2022 share confirmation, seasonality source;
   - synthetic station-strength acceptance;
   - revisit UD-001.

## 8a. Final regression 2026-12-07 (P19-X6 and re-run of the failed phases)

- **Full regression:** 3 domain APIs + kavach-api + a11y GREEN (504, 504, 686, 1435 tests; 50 Playwright a11y tests).
- **Re-run phases:** P08, P10, P17 GREEN.
- **P01-X2 RED (flaky):** one social-media test (`ai-draft-alert.test.ts`, migration 072 on pre-existing rows) hit `deadlock detected`; the same suite passed (686/686) in the full regression the same evening. Test-isolation issue, not a product defect; open.
- **P13-X4 RED (NFR-1 SQL):** rows-ready p95 16.3 s against 15 s (full answer p95 21.9 s, hybrid 22.8 s, image 7.0 s).
- **P14-V-perf RED (NFR-1 hybrid):** hybrid p95 27.2 s against 25 s (rows-ready SQL p95 11.7 s, image 8.1 s).
- **P14-X3 RED:** no human-signed IMAGES10 review yet (kit 1, operator).
- **Verdict on NFR-1:** each metric passes in some runs and fails in others on the live preview model (gemini-3.1-pro-preview); the margin is too thin to call it met. RB-P13 / RB-P14 latency is **REOPENED**. Options for the operator: a stable (non-preview) or faster model for NL_TO_SQL / DOCS_ANSWER, a provisioned-throughput endpoint, or a target expressed over several runs.
- P19-X3/X4/X5 need the demo VM and the rehearsals (unchanged). KEY-LEAK scan clean; no throwaway containers left.

## 9. Remaining risks and verification gaps

- **Real-gateway numbers are now measured (§4a)** on manufactured synthetic sets only, not on real data. **Not verified anywhere yet** (operator-only):
  - TLS and LUKS on the target VM;
  - the rehearsal results.

  The code paths behind them are tested with stub providers and synthetic data only.
- **Checks were rebuilt during the run.** The P19-X3 oracle was tightened (E-5), and the P12/P19 checks gained harness fixes (P12 probe exports, per-phase fresh environments) during this run. Earlier phase checks ran under the harness of their own time; all were re-run under the final harness in §4.
- **Pre-existing test hygiene (F-NARC-LLM):** social-media `narcotics-scorer.unit.test.ts` doesn't mock the LLM provider. With an OpenAI provider row present, it sends synthetic text to api.openai.com with no key (401) and falls back. No real data is involved; it should be mocked.
- **Timing-sensitive tests:** a few domain tests are sensitive under heavy host load (one 5 s timeout seen in P06, passed on re-run). The demo bundle runs on a single host.
- **No production deployment** was done or attempted. PUDA isn't deployed from this repo.
