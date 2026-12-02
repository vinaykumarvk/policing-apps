# AP KAVACH Phase 0 + 1: phased build plan (summary)

Machine-readable source: `docs/spec/ap-kavach/phased-plan.yaml` (PLAN-AP-KAVACH-P01 v1, 2026-12-02). This page summarises it. If the two disagree, the YAML is authoritative.

The plan has 19 phases, each sized for one goal run. Phases are ordered by layer: CONFLICT/migration, then PARTIAL changes, then MISSING data, service, API, UI and integration. Every phase lists its LLD test IDs and acceptance-case IDs. All 294 acceptance cases are assigned to a phase. Each phase also carries testing-contract commands, exit checks a machine can run, a retry budget of 3 before escalating to the operator, and the operator inputs it needs.

## Phases

| # | Phase | Depends on | Group | Critical |
|---|---|---|---|---|
| P01 | Green test baseline (FR-001) | — | PG-0 | yes |
| P02 | Gate DDL (ai-signoff 001/003) + DB role split for the domain databases (FR-015 WP-6, CAV-B05) | P01 | PG-1 | yes |
| P03 | CCTNS simulator: schema, generator and REST (FR-002 + FR-003) | P01, P02 | PG-2 | yes |
| P04 | Telugu i18n infrastructure: platform-web, locale checks, fonts (FR-016 part 1) | P01 | PG-1 | co-critical |
| P05 | Identity R1: EdDSA launch and delegation tokens, secret removal, MFA-only login, direct login off (FR-015 WP-1..4); IQW step run by the operator | P01, P04 | PG-2 | co-critical |
| P06 | Forensic publish step-up (FR-015 WP-5); lifts the PC-001 hold | P05 | PG-3 | no |
| P07 | AP hierarchy, postings, scoping and org-unit backfill (FR-008) | P02, P03, P04, P05 | PG-3 | yes |
| P08 | api-core LLM gateway, PII masker, embed/vision methods, NL hooks (gaps C-01..C-04) | P01 | PG-1 | no |
| P09 | kavach-api skeleton, kavach SSO, kavach-ui shell, kavach DB roles | P02, P03, P05, P07 | PG-4 | yes |
| P10 | Connector, Kafka and enrichment worker (FR-009) | P03, P09 | PG-5 | yes |
| P11 | Sign-off gate core and kavach queue (FR-012 core) | P02, P07, P09, P10 | PG-6 | yes |
| P12 | Legacy gate: migration 002, wrappers and UI basis fields in one phase (FR-012-legacy) | P02, P06, P07, P11 | PG-7 | no |
| P13 | NL query (FR-004) | P03, P08, P09, P10 | PG-6 | co-critical |
| P14 | Hybrid answers and image analysis (FR-005 + FR-006) | P13 | PG-7 | co-critical |
| P15 | Analytics service (FR-010) | P03, P10, P11 | PG-7 | yes |
| P16 | Map, alerts and role dashboards (FR-011) | P10, P11, P15 | PG-8 | yes |
| P17 | Evaluation harness and CI model gate (FR-013) | P13, P14, P15 | PG-8 | co-critical |
| P18 | Patrol recommendations (FR-014) | P11, P15, P16, P17 | PG-9 | yes |
| P19 | Demo bundle and rehearsal, plus security release R3 (FR-007 + FR-015 WP-7..10) | all | PG-10 | yes |

**Critical path (11 phases):** P01 → P02 → P03 → P07 → P09 → P10 → P11 → P15 → P16 → P18 → P19.
Two other paths have the same length: P01 → P04 → P05 → P07, and P10 → P13 → P14 → P17 → P18. P06, P08 and P12 have slack.

## Dependency graph

```mermaid
graph TD
  P01[P01 FR-001 baseline]:::crit
  P02[P02 gate DDL + role split]:::crit
  P03[P03 FR-002/003 simulator]:::crit
  P04[P04 FR-016 i18n infra]:::co
  P05[P05 FR-015 R1 identity]:::co
  P06[P06 FR-015 WP-5 step-up]
  P07[P07 FR-008 hierarchy]:::crit
  P08[P08 gateway + masker]
  P09[P09 kavach foundation]:::crit
  P10[P10 FR-009 events]:::crit
  P11[P11 FR-012 core]:::crit
  P12[P12 FR-012 legacy]
  P13[P13 FR-004 NL query]:::co
  P14[P14 FR-005/006]:::co
  P15[P15 FR-010 analytics]:::crit
  P16[P16 FR-011 map/dash]:::crit
  P17[P17 FR-013 evaluation]:::co
  P18[P18 FR-014 patrol]:::crit
  P19[P19 FR-007 bundle + R3]:::crit
  P01 --> P02 & P04 & P08
  P02 --> P03
  P04 --> P05
  P05 --> P06
  P02 & P03 & P04 & P05 --> P07
  P02 & P03 & P05 & P07 --> P09
  P03 & P09 --> P10
  P02 & P07 & P09 & P10 --> P11
  P02 & P06 & P07 & P11 --> P12
  P03 & P08 & P09 & P10 --> P13
  P13 --> P14
  P03 & P10 & P11 --> P15
  P10 & P11 & P15 --> P16
  P13 & P14 & P15 --> P17
  P11 & P15 & P16 & P17 --> P18
  P12 & P14 & P16 & P17 & P18 --> P19
  classDef crit fill:#fde2e1,stroke:#c0392b,stroke-width:2px
  classDef co fill:#fff4d6,stroke:#b9770e
```

The graph leaves out edges already implied by others: P19 depends on every phase.

## Parallel waves

| Wave | Phases |
|---|---|
| 0 | P01 |
| 1 | P02, P04, P08 |
| 2 | P03, P05 |
| 3 | P06, P07 |
| 4 | P09 |
| 5 | P10 |
| 6 | P11, P13 |
| 7 | P12, P14, P15 |
| 8 | P16, P17 |
| 9 | P18 |
| 10 | P19 |

## How the hard constraints are met

- **FR-001 first.** P01 has no dependencies. Every phase that touches a domain app or a shared package re-runs `npm run test:dopams && npm run test:forensic && npm run test:social-media`.
- **PC-001 (FX-16 no earlier than the publish step-up).** This is met by a release hold, not by build order (see the next section).
- **Backfill before the legacy gate.** The P07 backfill runs before P12. P12 ships migration 002, every `signOffAndApply` wrapper and the UI decision sheets together (FR-008 §10/§16, FR-012-legacy §6 steps 3 and 5).
- **FR-015 R1.** P05 holds the EdDSA launch tokens, the delegation-token primitives and the `PLATFORM_SSO_SECRET` removal sweep (D-3, §2.6). The IQW switch (WP-2, `~/compliant-parser`) is a separate step the operator runs in the same R1 window.
- **Service order.** Simulator (P03), then connector (P10), then analytics (P15), then FR-011, FR-013 and FR-014 (P16, P17, P18). FR-004/005/006 (P13, P14) come after the skeleton (P09) and the gateway and masker (P08). The bundle is last (P19).
- **Roles before probes that run as runtime logins.**
  - P02 builds the role tooling and the domain-database split.
  - P03 depends on P02 and applies the cctns_sim section before its truth-isolation probe.
  - P09 applies the kavach sections before P10 runs as `kavach_worker`.

## Constraint met only in part

**PC-001.** FR-001 cannot reach 0 failed without FX-16: tests F14–F18 and F22 get 403 `MFA_REQUIRED` until it lands (FR-001 §3). So FX-16 has to be built in P01, and the step-up (FR-015 WP-5) is built in P06. The plan keeps the rule at release time instead: **forensic-api is not deployed from this branch until P06 exits** (exit check P06-X5). If release R1 must go out first, forensic-api ships from `main`.

## Planning choices to note

- **WP-6 ahead of its release.** The FR-015 WP-6 role work is built in P02, earlier than FR-015 §11 groups it (R2), to satisfy the roles-before-probes constraint. Switching production database URLs to the runtime logins remains an operator step in release R2.
- **Work moved earlier than its owning LLD.**
  - `embed.ts` and `vision.ts` move into P08, so gap C-04 is resolved first.
  - `field-encryption.ts` moves into P14, because FR-006 needs it.
  - `docker-compose.test.yml` moves into P09, because the FR-009 and FR-012 tests use it.
- **Work with no owning LLD.** The kavach-ui scaffold is taken from UX SCR-001. `scripts/check-error-codes.mjs` and `check:licences` come from testing-contract global gates.
- **FR-012 core split.** The domain-app wiring moves from P11 to P12, because its tests need migration 002.
- **PPB-001 stays open.** The Telugu-name masking gap is not closed in Phase 0+1. Only synthetic data may reach a cloud LLM.
- **Phase count.** There are 19 phases against a target of about 16. Merging more would exceed one goal run or break the FR-015 R1/R2 release split.

## Operator inputs by phase

| When | Input | Phase |
|---|---|---|
| Before start | Org-unit mapping review (`deploy/hierarchy/org-unit-map.csv`) | P07 |
| Before start | AMB-10 VMs, TLS certificate, LUKS2 data disk | P19 |
| Before exit | LLM API key, held-out SEALED question set | P13 |
| Before exit | Document corpus, MIXED question set, 10 test images, image-check reviewer | P14 |
| Before exit | Survey of India check and boundary licence (AMB-28) | P16 |
| Before exit | Rehearsal question set, alternate-schema fixture, presentation reviewers | P19 |
| At release | Ed25519 signing key, demo users' TOTP enrolment, IQW maintenance window | P05 (R1) |
| At release | Runtime-login URL switch, approvals paused during cutover | P02 / P12 (R2) |
| At release | AP emblem | P07 |
| At release | NCRB 2022 share confirmation | P03 |
| At release | Telugu native review | P03, P04, P07, P19 |
