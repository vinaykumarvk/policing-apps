# Agent Insights Ledger — AP KAVACH (Phase 0 + Phase 1)

Advisory track only. Nothing here changes a spec until the spec owner accepts it through the amendment workflow.

Pass metadata:
- Stage: post-classification / pre-Gate-A (`1_brd` checkpoint), invoked manually
- Artefacts read: `docs/spec/ap-kavach/requirements.md` v1.0, `docs/spec/ap-kavach/process-classification.md`, `.claude/skills/policing-project-context/SKILL.md`
- Prior ledger: none (first pass; no rejected insights to honour)
- Cap: 10 insights (skill hard cap). Below-cut items noted at the end for the record, not proposed.
- `docs/spec/manifest.json` not updated: the operator asked for no repo writes besides this ledger, and AP KAVACH artefacts are kept out of the shared manifest (process-classification.md).

```yaml
---
- id: AIC-001
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: architecture-alternative
  priority: high
  observation: |
    §0.4 and AC-015-3 name "TimescaleDB (Apache-2 OSS image)". The Apache-2
    edition contains hypertables and basic time_bucket, but continuous
    aggregates, native compression, retention/reorder policies and the job
    scheduler for them live in the Timescale License (TSL) "community"
    edition, which is source-available and not OSI-approved. NFR-3
    (dashboards p95 <= 2 s at 100 concurrent users) and the weekly trend
    series in §0.6 are the workloads where teams usually reach for
    continuous aggregates.
  rationale: |
    BR-G3 requires OSI licences. If the build picks the `timescale/timescaledb`
    image (TSL) instead of the `-oss` variant, or an LLD assumes continuous
    aggregates, the programme rule is breached silently; if it sticks to the
    OSS edition, the dashboard performance plan needs another mechanism.
    Plain PostgreSQL declarative partitioning + pg_partman (PostgreSQL
    licence) + materialized views refreshed by the event consumer covers the
    same need at 100k FIRs and keeps the "TimescaleDB" wording in AC-015-3 as
    the only thing to reconcile.
  citation:
    - source: Timescale docs — TimescaleDB editions (Apache-2 vs Community/TSL feature matrix)
      url: https://docs.timescale.com/about/latest/timescaledb-editions/
    - source: Timescale License text (tsl/ directory)
      url: https://github.com/timescale/timescaledb/blob/main/tsl/LICENSE-TIMESCALE
    - source: pg_partman (PostgreSQL licence)
      url: https://github.com/pgpartman/pg_partman
  proposed_addition: |
    Add to §0.4 / AC-015-3: "Analytics store uses the TimescaleDB Apache-2
    edition image (`timescale/timescaledb:*-oss`) or plain PostgreSQL
    partitioning; no TSL-only feature (continuous aggregates, compression,
    retention policies) is used. Dashboard aggregates are precomputed by
    materialized views or rollup tables refreshed by the FR-009 consumer."
    Add a CI licence check that fails on TSL-only function calls in migrations.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "Keep TimescaleDB but only its Apache-2 edition (hypertables, time_bucket); use PostgreSQL materialized views refreshed on a schedule instead of TSL continuous aggregates, and add a CI licence check. Satisfies both the source ('TimescaleDB') and BR-G3. Requirements v1.2: AC-015-3, NFR-3 note, BR-G3."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-002
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: better-approach
  priority: high
  observation: |
    AC-004-2 and AC-008-3 require LLM-generated SQL to be read-only and scoped
    to the caller's jurisdiction. Industry experience with text-to-SQL is that
    scoping is most reliable when the database enforces it, not when the
    model is asked to add a WHERE clause or a regex filters the statement.
    A common edge case is prompt injection through data values (complaint
    text, person names) or through the question itself ("ignore the
    district filter"), plus CTE/subquery/function tricks (`pg_read_file`,
    `dblink`, `set_config`) that pass a naive "starts with SELECT" check.
  rationale: |
    Jurisdiction leakage is the highest-impact failure in this feature. The
    robust pattern is defence in depth: (1) the query runs as a dedicated
    low-privilege role with only SELECT on curated views; (2) PostgreSQL
    row-level security or security_barrier views filter by the caller's
    node path, set per transaction via `SET LOCAL app.node_path`; (3) the
    generated SQL is parsed to an AST (sqlglot, MIT) and checked against an
    allow-list of relations and functions before execution; (4) the
    rationale step sees only returned rows. With RLS, AC-008-3 holds even
    when the model omits the filter.
  citation:
    - source: PostgreSQL docs — Row Security Policies
      url: https://www.postgresql.org/docs/current/ddl-rowsecurity.html
    - source: sqlglot SQL parser/transpiler (MIT)
      url: https://github.com/tobymao/sqlglot
    - source: OWASP Top 10 for LLM Applications — LLM01 Prompt Injection
      url: https://genai.owasp.org/llmrisk/llm01-prompt-injection/
  proposed_addition: |
    Add AC-004-6: "Jurisdiction scope is enforced by the database (RLS
    policies or security-barrier views keyed on a per-transaction node-path
    setting) under a query role that has no access to base tables, system
    catalogs beyond the data dictionary, or untrusted functions. Generated
    SQL is AST-validated against a relation/function allow-list before
    execution." Add to FR-013 evaluation: a red-team set of at least 20
    scope-escape and injection prompts (English + Telugu) with 0 leaks as
    the pass bar.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "Scope must not depend on the LLM's WHERE clause. v1.2 AC-004-6: database-enforced scope (low-privilege role + row-level security on cctns) plus parsed-SQL validation, and AC-004-7: a scope-escape / prompt-injection test set."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-003
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: known-edge-case
  priority: high
  observation: |
    §0.6 ("geocoded to police station") and AC-009-3 ("enrich events with
    police-station geo-coordinates") place every FIR of a station at one
    point. Hotspot methods in AC-010-1 (DBSCAN, K-means), heatmaps in
    AC-011-1 and grid-cell patrol recommendations in FR-014 then cluster
    station centroids rather than incidents, so every "hotspot" is a police
    station. A related edge case: DBSCAN over raw lat/long uses Euclidean
    degrees unless the haversine metric (radians) is configured.
  rationale: |
    Real CCTNS IIF-1 records a place of occurrence (often free text, sometimes
    lat/long from the CCTNS mobile app); crime analysts geocode that, not the
    station. For a synthetic programme the generator is the only source of
    incident location, so it needs to emit occurrence coordinates inside the
    station's jurisdiction polygon, weighted by plausible land use (roads,
    markets, bus stands from OSM), with station-centroid fallback flagged as
    low-precision. Without this, the analytics deliverables can pass their
    ACs while being meaningless in a demo.
  citation:
    - source: NCRB CCTNS Integrated Investigation Form IIF-1 (place of occurrence fields), via NCRB
      url: https://ncrb.gov.in/
    - source: scikit-learn DBSCAN (metric='haversine' requires radians, ball_tree)
      url: https://scikit-learn.org/stable/modules/generated/sklearn.cluster.DBSCAN.html
    - source: Chainey, Tompson & Uhlig (2008), "The utility of hotspot mapping for predicting spatial patterns of crime", Security Journal 21
      url: https://doi.org/10.1057/palgrave.sj.8350066
  proposed_addition: |
    Amend AC-002-1/AC-002-3: "FIR occurrence location is generated as
    lat/long within the station jurisdiction polygon, with a
    `GEO_PRECISION_CD` (EXACT / LOCALITY / STATION_CENTROID)." Amend
    AC-009-3: "enrichment uses occurrence coordinates; station centroid only
    as a flagged fallback." Add BR: hotspot and patrol analytics exclude or
    down-weight STATION_CENTROID points. Add a station-jurisdiction polygon
    master to FR-008 (synthetic Voronoi around station points is acceptable
    if public boundaries are unavailable, labelled synthetic).
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "Station-level coordinates make hotspots meaningless. v1.2 AC-002-1 adds occurrence latitude/longitude generated inside the station area with a precision code; §0.6 enrichment uses occurrence coordinates, station only as fallback; DBSCAN uses haversine (LLD)."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-004
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: missing-requirement
  priority: high
  observation: |
    AC-010-5 applies precision >= 80% / recall >= 75% to "each model", but
    clustering (DBSCAN/K-means), STL decomposition and 4-week forecasts have
    no native precision/recall; isolation forest needs labelled anomalies to
    score at all. The criterion therefore has no defined test for half the
    models in FR-010, which tends to surface at Gate C or evaluation time.
    A further common edge case: isolation forest on weekly counts per
    station x crime head (many cells with 0–3 events) yields high false-
    positive rates; count-based expected-value tests are the usual choice.
  rationale: |
    Crime-analysis practice evaluates hotspots with the Predictive Accuracy
    Index (PAI) / hit rate on a later time window, forecasts with scale-free
    errors (MASE) under rolling-origin back-testing against a seasonal-naive
    baseline, and count anomalies with Poisson/negative-binomial control
    limits (as in CDC EARS / Farrington-style surveillance). Precision/recall
    then apply cleanly to: risk/repeat-offender classifiers, anomaly flags
    against injected labelled anomalies, and hotspot cells treated as a
    binary "next-window hotspot" prediction. Fixing the mapping now lets
    FR-013 and the CI regression gate be written.
  citation:
    - source: Chainey et al. (2008) — Predictive Accuracy Index for hotspot maps
      url: https://doi.org/10.1057/palgrave.sj.8350066
    - source: Hyndman & Athanasopoulos, Forecasting: Principles and Practice (3e) — accuracy (MASE) and time-series cross-validation
      url: https://otexts.com/fpp3/accuracy.html
    - source: PySAL esda — Getis-Ord Gi* local hotspot statistic (BSD-3)
      url: https://pysal.org/esda/
  proposed_addition: |
    Add a metric map to FR-010/FR-013: classifiers (risk, repeat offender) ->
    precision, recall, AUC, FPR; anomaly -> precision/recall against
    labelled anomalies injected by the generator; hotspots -> PAI and hit
    rate on the following window, plus precision/recall of "top-k cells";
    forecasts -> MASE vs seasonal-naive with rolling-origin splits. All
    splits are temporal (train on earlier weeks, test on later), never
    random. RFP 4.14 thresholds apply to the precision/recall rows; others
    carry their own stated bar.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-010-5 keeps the RFP's own hotspot metric (precision @ top-decile) and adds PAI as reported; forecasts reported as MASE (threshold CAV-005); anomalies scored against planted labels; all splits time-ordered (AC-013-4). Model choice for anomalies stays within the agent's freedom."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-005
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: known-edge-case
  priority: high
  observation: |
    Models trained and evaluated on data from the same generator (AC-002-3,
    AC-010-5) tend to recover the generator's own rules, so high precision
    measures generator fidelity rather than model skill, and low precision
    may reflect a generator with no learnable signal. Both outcomes are
    common in synthetic-only ML programmes. The risk/repeat-offender model
    (AC-010-4) adds a second concern: features that proxy caste, religion or
    locality encode bias that a synthetic generator can amplify.
  rationale: |
    Practices that keep synthetic evaluations honest: (1) calibrate marginal
    distributions to public aggregates (NCRB "Crime in India" district/
    crime-head tables, AP Police annual figures) and record the calibration
    source; (2) give the generator a documented latent process with known
    signal — e.g. near-repeat / self-exciting point processes for
    burglary-type crimes, which are well studied — plus noise and label
    noise; (3) hold out with a different seed and a perturbed parameter set,
    not only a different seed; (4) always report a trivial baseline
    (previous-period counts, prior-arrest count) so a metric has context;
    (5) run Fairlearn group metrics on any person-level score. This also
    supports the honesty rule in project context.
  citation:
    - source: Mohler et al. (2011), "Self-Exciting Point Process Modeling of Crime", JASA 106(493)
      url: https://doi.org/10.1198/jasa.2011.ap09546
    - source: Lum & Isaac (2016), "To predict and serve?", Significance 13(5) — feedback-loop bias in predictive policing
      url: https://doi.org/10.1111/j.1740-9713.2016.00960.x
    - source: NCRB Crime in India statistics
      url: https://ncrb.gov.in/
    - source: Fairlearn (MIT)
      url: https://fairlearn.org/
  proposed_addition: |
    Add AC-002-6: "The generator's data-generating process (rates, seasonal
    factors, spatial process, offender recurrence, injected anomalies) is
    documented in a generator card with the public calibration sources."
    Add AC-013-4: "Every metric is reported next to a stated baseline and
    computed on a held-out set produced with a different seed and perturbed
    generator parameters; person-level scores also report Fairlearn group
    metrics over synthetic protected attributes." Add BR: person-level risk
    models exclude caste, religion and community fields and their direct
    proxies; exclusions are listed in the model card.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 adds AC-002-7 (generator calibrated to NCRB public statistics, documented generator card, held-out set from different generator parameters), AC-013-5 (baselines beside every metric) and BR-G7 (no caste, religion or community features in person-level risk models; Fairlearn disparity report)."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-006
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: architecture-alternative
  priority: high
  observation: |
    AC-009-2 has the simulator publish new/updated FIRs to Kafka, and §5
    requires "no event loss". Writing to PostgreSQL and then to Kafka from
    application code is the classic dual-write problem: a crash between the
    two loses or duplicates events. Separately, a real CCTNS will almost
    certainly not push to our Kafka; the realistic real-mode path is polling
    the "changed-since" sync endpoint (AC-003-1). If the simulator publishes
    directly, the simulator path and the real path diverge, which touches the
    escalation trigger "a contract choice would bind the real CCTNS
    integration". Minor: the event schema is `cctns.fir.v1` in requirements
    and `new-fir.v1` in process-classification.
  rationale: |
    The usual fix is either a transactional outbox (row written in the same
    transaction, relayed to Kafka) or log-based CDC (Debezium PostgreSQL
    connector, Apache-2). Better still for BR-G4 fidelity: the CCTNS
    connector in `packages/api-integrations` polls changed-since in both
    modes and produces to Kafka with an idempotent producer keyed by FIR id,
    so the simulator and real paths share code. At single-host demo scale
    (NFR-4) one KRaft broker is adequate; note that Redpanda, a frequent
    "simpler Kafka" suggestion, is BSL-licensed and excluded by BR-G3, while
    a PostgreSQL-only queue would not meet AC-009-2's Kafka wording.
  citation:
    - source: Transactional Outbox pattern (Chris Richardson, microservices.io)
      url: https://microservices.io/patterns/data/transactional-outbox.html
    - source: Debezium PostgreSQL connector (Apache-2)
      url: https://debezium.io/documentation/reference/stable/connectors/postgresql.html
    - source: Apache Kafka idempotent producer (enable.idempotence)
      url: https://kafka.apache.org/documentation/#producerconfigs_enable.idempotence
    - source: Redpanda Business Source License
      url: https://github.com/redpanda-data/redpanda/blob/dev/licenses/bsl.md
  proposed_addition: |
    Amend AC-009-2: "FIR change events are produced by the CCTNS connector
    from the changed-since sync contract (identical code path in simulator
    and real mode), with an idempotent producer keyed by FIR number and a
    persisted high-water mark; consumers are idempotent on (FIR number,
    version)." Add AC-009-5: "Killing the producer or broker mid-run and
    restarting yields exactly the source FIR set in the analytics store (no
    loss, no duplicates)." Align the topic/schema name across artefacts.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-009-2 requires a transactional outbox so FIR writes and events cannot diverge, produced by the CCTNS connector so simulator and real modes share one path; event name fixed to cctns.fir.v1 everywhere (classification amended)."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-007
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: better-approach
  priority: medium
  observation: |
    AC-004-4 (45/50 correct) and §0.6 ("exact match on expected values")
    use one 50-question set as both the tuning target and the acceptance
    bar, so prompts tend to be tuned to it and the score stops predicting
    unseen questions. Oracle-style names (`_CD`, `_DT`) and coded values
    (crime head codes, district names in Telugu script vs English) are the
    biggest known accuracy drag on cryptic enterprise schemas.
  rationale: |
    Text-to-SQL benchmarks score execution accuracy (compare result sets,
    order-insensitive unless ORDER BY is asked) rather than string or value
    exact match. Techniques with documented gains on such schemas:
    retrieval of similar question->SQL pairs as few-shot examples
    (DAIL-SQL), column descriptions plus value hints in the data dictionary
    (BIRD "evidence"), a value index so "Guntur" / "గుంటూరు" / "GNT" map to the
    right code, and one self-correction retry on SQL error. A split of
    development questions vs. a sealed held-out set (with paraphrases and
    Telugu variants) gives a credible number for the RFP.
  citation:
    - source: BIRD text-to-SQL benchmark (execution accuracy, external-knowledge evidence)
      url: https://bird-bench.github.io/
    - source: Gao et al. (2023), DAIL-SQL, "Text-to-SQL Empowered by Large Language Models: A Benchmark Evaluation"
      url: https://arxiv.org/abs/2308.15363
    - source: Spider benchmark — execution accuracy metric
      url: https://yale-lily.github.io/spider
  proposed_addition: |
    Amend AC-004-4 / AC-007-3: "Correctness is execution accuracy against a
    reference SQL's result set. The rehearsal set is split into a
    development set and a sealed held-out set of at least 50 questions
    (>= 30% Telugu, >= 20% paraphrases of dev questions); the 45/50 bar
    applies to the held-out set." Amend AC-004-3: "the data dictionary
    carries column descriptions and code-value lists (English + Telugu
    labels), generated from schema comments and master tables."
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-004-4 measures execution accuracy (returned rows match expected) on a sealed held-out set of 50 questions including Telugu and paraphrases, separate from the tuning set."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-008
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: library-suggestion
  priority: medium
  observation: |
    AC-011-1 names MapLibre and PostGIS but no basemap source. The default
    demo shortcut — tile.openstreetmap.org raster tiles — is disallowed for
    application use by the OSMF tile policy and fails in an offline demo VM
    (AC-007-1). Two further edge cases: OSM-derived data is ODbL and needs
    visible attribution, and maps shown to Indian government users are
    expected to depict India's external boundaries per Survey of India / DST
    guidance, which generic global basemaps do not always do.
  rationale: |
    A fully open, offline stack: a Protomaps PMTiles extract of Andhra
    Pradesh (single static file, BSD tooling, served by any HTTP server or
    the existing proxy) for the basemap, and Martin (Apache-2/MIT) or
    pg_tileserv (Apache-2) to serve PostGIS vector tiles for FIRs, hotspots
    and jurisdiction polygons. This avoids running GeoServer (GPL) for
    Phase 1 and keeps the bundle small. District and station boundaries for
    AP's 26 post-2022 districts need a named, licence-checked source.
  citation:
    - source: OSMF Tile Usage Policy
      url: https://operations.osmfoundation.org/policies/tiles/
    - source: OpenStreetMap copyright and ODbL attribution
      url: https://www.openstreetmap.org/copyright
    - source: Protomaps PMTiles
      url: https://docs.protomaps.com/
    - source: Martin vector tile server (MapLibre org)
      url: https://maplibre.org/martin/
    - source: pg_tileserv (Crunchy Data, Apache-2)
      url: https://github.com/CrunchyData/pg_tileserv
  proposed_addition: |
    Add AC-011-5: "The basemap is served from a bundled PMTiles extract of
    Andhra Pradesh (no third-party tile server at runtime); operational
    layers are PostGIS vector tiles via Martin or pg_tileserv; OSM/ODbL
    attribution is visible; India's external boundary follows Survey of
    India depiction." Add to FR-008: name the source and licence of
    district, sub-division and station boundary geometry, or mark them
    synthetic.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-011-5: bundled Protomaps PMTiles basemap for AP (works offline), PostGIS layers via an open-source tile server, ODbL attribution, Survey of India boundary depiction; boundary data source recorded as CAV-006 (Stage 2)."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-009
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: known-edge-case
  priority: medium
  observation: |
    FR-008 models a strict tree (State -> Range/Commissionerate -> ... ->
    PS) with prefix matching. Common edge cases in Indian police
    hierarchies: commissionerates that sit outside the range chain; police
    districts that differ from revenue districts; state-wide or multi-district
    units (CID, cyber crime PS, women PS, railway police) whose cases sit
    outside the territorial tree; officers holding additional charge of a
    second node; and transfers, where a posting change also raises the
    question of access to cases the officer handled at the previous node.
    Another known issue: if the node path is carried in a token, a posting
    change does not take effect until the token expires (AC-008-4).
  rationale: |
    PostgreSQL `ltree` (PostgreSQL licence) gives indexed ancestor/descendant
    queries and fits AC-008-3 and the RLS approach in AIC-002. Modelling
    postings as time-bounded rows (valid_from/valid_to, primary vs
    additional charge) and scope as a set of node paths handles dual charge
    and transfers without special cases, and a "scope version" checked
    server-side lets a posting change apply immediately.
  citation:
    - source: PostgreSQL ltree extension
      url: https://www.postgresql.org/docs/current/ltree.html
    - source: Andhra Pradesh Police — organisation structure (ranges, commissionerates, units)
      url: https://citizen.appolice.gov.in/
  proposed_addition: |
    Amend AC-008-1: "Hierarchy nodes carry a type (territorial / unit);
    non-territorial units (CID, cyber, railway, women PS) attach at their
    supervising level." Amend AC-008-4: "Postings are time-bounded; a user
    may hold several concurrent postings (primary + additional charge);
    scope is the union; a posting change takes effect on the next request
    without re-login." Add a BR on post-transfer access to previously
    handled cases (decision for the spec owner).
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-008-1 uses ltree paths and covers state-wide units; AC-008-4 adds dated postings and a 15-minute maximum delay for scope changes."
  rolled_into_artefact: null
  rolled_into_artefact_section: null

- id: AIC-010
  raised_at: 2026-12-01T00:00:00Z
  raised_at_stage: 1_brd
  source_skill: agent-insights-pass
  artefact_reviewed: docs/spec/ap-kavach/requirements.md
  type: known-edge-case
  priority: medium
  observation: |
    FR-012 fixes what a sign-off records and that it is immutable, but not
    who may sign. Common edge cases in human-in-the-loop gates: the officer
    who requested an output signs it off; an officer signs an output about
    a node outside their jurisdiction or below the required rank; a
    recommendation signed for one shift is issued after its risk scores are
    stale; and "concur" becomes a rubber stamp (automation bias) when the
    model's recommendation is shown before the officer records an
    independent basis.
  rationale: |
    Human-oversight guidance (EU AI Act Art. 14; NIST AI RMF "Manage")
    stresses that overseers must be able to disagree and be aware of
    automation bias, and audit practice adds separation of duties.
    Enforcing "signer != requester", "signer's scope covers the output's
    node and rank >= configured minimum", and an expiry on recommendations
    are cheap at the API/DB layer. Immutability is usually enforced with
    REVOKE UPDATE/DELETE plus a BEFORE UPDATE trigger that raises, and
    optionally chaining into `packages/audit-ledger`.
  citation:
    - source: EU AI Act, Article 14 — Human oversight (incl. automation bias)
      url: https://artificialintelligenceact.eu/article/14/
    - source: NIST AI Risk Management Framework 1.0
      url: https://www.nist.gov/itl/ai-risk-management-framework
    - source: Parasuraman & Manzey (2010), "Complacency and Bias in Human Use of Automation", Human Factors 52(3)
      url: https://doi.org/10.1177/0018720810376055
  proposed_addition: |
    Add AC-012-5: "The signer differs from the requester, holds a posting
    whose scope covers the output's node, and meets a configured minimum
    rank per output type; violations return 403 and are audited." Add
    AC-012-6: "Patrol recommendations carry a validity window (the shift);
    an expired recommendation cannot be signed or issued." Add AC-012-7:
    "Immutability is enforced by revoked UPDATE/DELETE privileges and a
    rejecting trigger, verified by a test that attempts both as the app role."
    UX handoff: consider capturing the independent basis before revealing
    the model's suggested decision.
  status: accepted
  decided_at: null
  decided_by: null
  decision_reason: "v1.2 AC-012-5: signer differs from the requester, holds jurisdiction over the output's node and the minimum rank for its type; recommendations expire at the end of their shift; immutability tested at database level."
  rolled_into_artefact: null
  rolled_into_artefact_section: null
---
```

## Below the cut (not proposed; recorded for a later pass)

- FR-006: strip EXIF/GPS metadata before sending images to the vision API, and cross-check number plates with a deterministic OCR (PaddleOCR) since vision LLMs commonly hallucinate plate characters.
- FR-004/BR-G2: PII masking of rows before the rationale step conflicts with name-based answers; Microsoft Presidio (MIT) with custom Indic recognizers and reversible pseudonyms is a common pattern.
- Telugu/English name matching in the simulator and query service (transliteration variants) via `pg_trgm` and phonetic normalisation.
