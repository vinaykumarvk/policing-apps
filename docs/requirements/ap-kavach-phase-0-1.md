# AP KAVACH remediation — Phase 0 (foundation sprint) + Phase 1 (platform foundations + Crime Pattern Analytics)

Source: Claude doc "AP KAVACH RFP vs Policing Apps — Capability Comparison", tab "Remediation plan" (2026-12-01). Gap IDs (X*, M*) refer to that comparison. Programme rules: `.claude/skills/policing-project-context/SKILL.md`.

## Constraints (decided by the user, 2026-12-01)

- Built regardless of the bid outcome. T = project start.
- LLMs via cloud APIs only, through the shared gateway (`packages/api-core/src/llm/llm-provider.ts`). On-prem models deferred.
- Synthetic and public data only; mask personal data before every LLM call. No department data or interface documents will be provided.
- Outside software open source only (OSI licences; GPL components run as separate services). CCTNS simulator on PostgreSQL with an Oracle-style schema.
- External interfaces (CCTNS, ICJS, NAPIX, Shakti, …) are contract-faithful simulators behind `packages/api-integrations` with a per-connector `mode: simulator | real`.
- PUDA apps are out of scope.

## Phase 0 — foundation sprint (first ~3 weeks)

| # | Deliverable | Gaps | Done when |
|---|---|---|---|
| 0.0 | Green test baseline: fix the 62 pre-existing failures (mostly schema drift; apply `packages/api-core/src/migrations/shared/*` via the app migration runners) — see `docs/reviews/test-baseline-2026-12-01.md` | — | dopams-api, forensic-api, social-media-api suites 0 failed against a fresh migrated + seeded DB |
| 0.1 | CCTNS simulator v1: PostgreSQL, Oracle-style CCTNS schema from NCRB IIF-1..IIF-7 (FIR, crime details, arrest, seizure, final report, court disposal, appeal); deterministic synthetic AP data generator (26 districts, Telugu + English names, BNS sections) | X1, X3, X20 | 100k FIRs with linked entities load in < 30 min |
| 0.2 | Text-to-SQL service: mount `createNlQueryRoutes` in the query service; auto-generated data dictionary; explanation produced after SQL executes; returns answer + SQL + rows used + rationale | X20, X10 | 45/50 rehearsal queries correct |
| 0.3 | Hybrid answers: route to SQL, document RAG or both; citations + retrieval trace | X20, X14 | Mixed questions answered with both sources cited |
| 0.4 | Image analysis via the gateway (cloud vision API): scene description, object/weapon/vehicle detection, plate/text reading | X20, M2.4 | 10 sample images described without factual errors |
| 0.5 | Demo bundle: one Docker Compose package + 2-hour install runbook | X20 | Clean install on a fresh VM < 2 h |
| 0.6 | Rehearsal set: 50+ queries scored on the RFP rubric (3 answer + 1 justification + 1 presentation) | X20 | Two dry runs within 48 h |

## Phase 1 — platform foundations + Crime Pattern Analytics (go-live T+1)

| Deliverable | Gaps |
|---|---|
| AP hierarchy and masters (DGP → Range IG/DIG → CP/SP → SDPO/ACP → CI → SHO; districts, commissionerates, sub-divisions, circles, police stations as tables); data scoped by hierarchy position | X13, M1.7 |
| Integration hub + event stream: connector simulator/real switch; Apache Kafka topic fed by CCTNS-simulator new-FIR events; geo/time enrichment | X1, X2, M1.1 |
| Analytics service (Python): DBSCAN/K-means hotspots, seasonal decomposition + forecasting, isolation-forest anomalies, repeat-offender scoring, logistic-regression / random-forest risk scores | M1.2, M1.3, M1.4, M1.6, M1.8 |
| Live crime map + dashboards: MapLibre + PostGIS heatmaps by state/district/sub-division, configurable alert rules, role dashboards | M1.1, M1.5, M1.7, X4 |
| Patrol and resource recommendations from risk scores (advisory, behind the sign-off gate) | M1.6 |
| Universal AI sign-off gate: recorded officer decision, basis, rank, server timestamp before any AI output supports adverse action; no bypass or backdating | X16 |
| Evaluation harness: held-out sets, precision/recall/AUC per model, UAT report generator (metrics labelled synthetic) | X19 |
| Security baseline: TLS 1.3, AES-256 at rest, MFA enforced in all apps, TimescaleDB for time series | X11, X3 |
| Telugu in every UI and the platform shell | X12 |

RFP acceptance thresholds (RFP 4.14): Crime Pattern Analytics precision ≥ 80%, recall ≥ 75% on held-out data.
