# Process classification — AP KAVACH Phase 0 + Phase 1

Input: `docs/requirements/ap-kavach-phase-0-1.md` · Classified 2026-12-01 · Path supplied by operator (`--path full`); this file records the envelope.

Artefacts for this feature live in `docs/spec/ap-kavach/` so they do not overwrite the completed platform-integration programme (`docs/spec/manifest.json`, `docs/spec/phased-plan.yaml`, `docs/spec/pipeline*`).

```yaml
selected_path: full
rationale: >
  Two phases, ~16 deliverables across 5 apps and 3 new services (CCTNS simulator,
  query service, Python analytics). Touches auth/authorization (hierarchy scoping,
  AI sign-off gate), data model (new schemas, migration-runner change), external
  contracts (simulator APIs), and data-sensitive ML. Brownfield: specification
  artefacts are written as amendments to the existing architecture, not greenfield.
objective: >
  Phase 0 and Phase 1 deliverables in docs/requirements/ap-kavach-phase-0-1.md are
  implemented and verified: green test baseline; CCTNS simulator + synthetic data;
  text-to-SQL/hybrid query service with image analysis; demo bundle; AP hierarchy
  scoping; integration hub with simulator/real switch and Kafka event stream;
  analytics service meeting the RFP 4.14 thresholds on held-out synthetic data;
  crime map and role dashboards; universal AI sign-off gate; evaluation harness;
  security baseline; Telugu everywhere.
autonomy_envelope:
  context:
    - .claude/skills/policing-project-context/SKILL.md (programme rules)
    - docs/requirements/ap-kavach-phase-0-1.md
    - docs/reviews/test-baseline-2026-12-01.md
    - ARCHITECTURE_AND_DESIGN_v2.0.md, docs/spec/auth-entitlements-contract.md, docs/spec/data-classification-policy.md
    - packages/api-core (llm-provider, nl-query-routes), packages/api-integrations (connectors), packages/authz
  constraints:
    - LLMs via cloud APIs only through the shared gateway; synthetic/public data only; mask PII before every call
    - open-source outside software only (OSI; GPL as separate services); CCTNS simulator on PostgreSQL
    - external systems are contract-faithful simulators with mode simulator|real; no real endpoints
    - no edits to PUDA apps (apps/api, apps/citizen, apps/officer) except shared-package fallout
    - follow CLAUDE.md (i18n, mobile-first) and policing-* override skills
    - never weaken or delete a failing test to get green; classify failures per repair discipline
    - every migration is additive and idempotent; no destructive DB change without approval
  freedom:
    - choice of libraries within the open-source rule; internal module layout of new services
    - synthetic data generator design; model choice per analytics task
    - UI composition within the existing design tokens
  evidence_required:
    - per-phase exit check scripts (docs/spec/ap-kavach/pipeline/checks/*) green
    - full API suites 0 failed against a fresh migrated+seeded DB
    - evaluation report with precision/recall per model, labelled synthetic
    - traceability: every deliverable -> FR -> tests
  escalate_when:
    - destructive or irreversible DB change
    - analytics cannot reach thresholds on synthetic data after one redesign
    - a contract choice would bind the real CCTNS/ICJS integration irreversibly
    - a fix would require changing a test's expected behaviour (oracle defect)
minimum_artefacts:
  required:
    - requirements.md (FRs + acceptance criteria) -> Gate A
    - data-model.md (+ migrations list) -> Gate B
    - architecture.md (amendment: new services, data flows, deployment)
    - contracts/ (simulator OpenAPI + DDL, query-service API, analytics API, sign-off contract) -> Gate C
    - gap-analysis.md (EXISTS/PARTIAL/MISSING/CONFLICT per FR)
    - ux handoff for new screens (crime map, dashboards, sign-off, query console)
    - lld/ for FRs needing implementation detail
    - acceptance cases
    - phased-plan.yaml + pipeline/ harness (dry-run proven)
  skipped_with_reason:
    - guidelines-generator: CLAUDE.md + policing-ui-conventions + policing-review-context already are the guidelines
contracts:
  reuse: [docs/spec/auth-entitlements-contract.md, packages/api-core NL query, packages/api-integrations connector types]
  amend: [authz jurisdiction levels (AP hierarchy), app migration runners (shared migrations)]
  create: [cctns-simulator DDL + REST OpenAPI, query-service API, analytics-service API, ai-signoff contract, event schema cctns.fir.v1]
verification_plan:
  tests_to_write: [simulator contract tests, query-service accuracy set (50 queries), analytics evaluation sets, sign-off gate tests, hierarchy scoping tests]
  tests_to_run: [npm test per API (fresh DB), platform-api tests, analytics pytest, typecheck all workspaces]
  review_skills: [full-review no-fix, security-review, ui-review, cross-fr-review]
risks:
  - 62 failing tests (schema drift) block reliable gates until 0.0 lands
  - synthetic data may not support meaningful precision/recall; metrics must be labelled synthetic
  - Phase 1 scope is large for one month; quarantine items rather than freeze the phase
open_questions: []
recommended_next_command: "requirements capture -> Gate A (docs/spec/ap-kavach/requirements.md)"
```
