# ADR-006 Phase 5 (Entity Registry, Case360 and Search) — exit report

Phase: P5-06 of `docs/spec/adr006-p5/phased-plan.yaml`. Date: 2026-12-11. Branch `adr006-p5-run`
(base tag `adr006-p5-base`; P5-01 `75bb370`, P5-02 `164c2f6`, P5-03 `0f9ba47`, P5-04 `ea11b3a`, P5-05 `6cbb3d7`,
operator amendments `aab7a2f`, `cca2c04`, `61d63b5` (catalogue 1.4.1), `f01c9bc`; P5-06 this commit).
Verdict: **Done.** The P5-06 oracle is GREEN (run 6, section 2: 190 checks, every earlier oracle still GREEN in the
aggregate) after operator amendments 1.4.1 (`61d63b5`, B-P5-04-1) and `f01c9bc` (B-P5-06-3). A FIR accused from CCTNS (via case-fir), a DOPAMS subject and a
social-media actor become one officer-confirmed entity that resolves from each of the three domains; Case360 and Search
are built only from events; a revert splits the entity again; no raw identifier reaches the registry, the read side or
any observation. The production rollout is the human-run `deploy-runbook.md`, which has **not** been run.

ADR exit criterion (`docs/adr/006-unified-police-platform-microservices.md`, row 5): "Case360 served from events; one
person id resolvable across ≥ 3 domains".

## 1. What changed, per phase, with evidence

All oracles: `docs/spec/pipeline-adr006-p5/checks/p5-0N.sh`. "GREEN in the aggregate" = the line
`ok aggregate: p5-0N still GREEN` (or `GREEN on retry`) in the final P5-06 run (section 2), in which every earlier
oracle was re-run in full.

| Phase | Decision | What changed | Evidence |
|---|---|---|---|
| **P5-01** Fingerprint chassis, audiences | D-P5-1 | `packages/api-core/src/entity/**`: normalizers (phone, national id, handle, name, age band), `createFingerprinter` / `fingerprinterFromEnv` (keyed HMAC-SHA256 over `<kind>:<normalized>`, key ≥ 32 chars, key id pattern), `buildObservationEnvelope` + `ENTITY_OBSERVED_TOPIC` validated by the catalogue. authz audiences `entity-registry` and `read-models`; platform-api migration `010_entity_audiences.sql` pins their role keys (viewer / reviewer; viewer). | `75bb370`; `p5-01.sh` (`_entity_probe.mjs chassis` recomputes every HMAC with node:crypto) GREEN in the aggregate |
| **P5-02** Producers of `entity.observed.v1` | D-P5-2 | cctns-simulator scope `cctns.person.identifiers.read` (migration 006); case-fir observes every FIR **accused** (victims, complainants, witnesses never) in the cursor transaction; dopams subjects (migration 074 sequence, create / update / merge / unmerge) and social-media actors (new `POST /api/v1/actors`, migration 076) enqueue in their business transaction; backfill scripts `emit-entity-observations.ts` in dopams and social-media. Without a key: one `entity observations disabled` line, nothing emitted. | `164c2f6`; `p5-02.sh` (case-fir image against the oracle CCTNS stub; observations on Kafka with independently computed fingerprints, accused only, no raw values) GREEN in the aggregate |
| **P5-03** Entity Registry | D-P5-3, OD-1, OD-2 | New `apps/entity-registry-api` (database / schema `entity_registry`): consumes `entity.observed.v1`, one entity per source record, proposes **candidates only** — strong (shared phone / national id / handle fingerprint, 0.9) or weak (`name_age`, 0.5); only an officer's accept merges, every merge has a revert; reject / revert suppress the pair until a new shared fingerprint. Publishes `entity.resolved.v1`, `entity.linked.v1` and `audit.event.v1` (actor = the officer) through its outbox. Scoped review API under audience `entity-registry`. | `0f9ba47`; `p5-03.sh` (registry image, Postgres + Kafka; no auto-merge, accept / reject / revert, scope, roles, events, audit, no raw values in the database, no fingerprint in logs) GREEN in the aggregate |
| **P5-04** Read side: Case360 and Search | D-P5-4, OD-4 | New `apps/read-side-api` (database / schema `read_side`; audiences `read-models`, services `read-models` + `search`): version-gated consumers of `cctns.fir.v1`, `forensic.finding.v1`, `entity.observed.v1` (source ref, status, context only — never fingerprints), `entity.resolved.v1`, `entity.linked.v1`; `GET /api/v1/case360/:caseId` (`platform.case360.v2`) and `GET /api/v1/search`; scope-filtered in SQL; every read and search audited. platform-api's fixture Case360 removed (`services/case-projection.ts`, `routes/case360.routes.ts`, `fixtures/platform/cases.json`; two test files deleted with that behaviour, listed in the commit). | `ea11b3a`; `p5-04.sh` (`_entity_probe.mjs readside`: Case360 from events with a stale replay ignored, district scoping, search kinds and 400s, audit actor = reader, no fingerprint in `read_side`) GREEN in the aggregate |
| **P5-05** Shell and edge | D-P5-5 | Edge routes `/api/entity-registry/` and `/api/read-models/` (cookie `pp_at_<aud>` or Bearer, else 401), rendered only when `ENTITY_REGISTRY_API_HOST` / `READ_MODELS_API_HOST` are set; platform-web views `#search`, `#cases/<caseId>`, `#entities/review`, `#entities/<id>` with reason dialogs for accept / reject / revert, deep links into the owning domain, never a fingerprint; nav entries only with a role on the audience. | `6cbb3d7`; `p5-05.sh` (`_edge_probe.mjs`, platform-web suite) GREEN in the aggregate |
| **P5-06** Exit | D-P5-6, D-P5-7 | One-URL stack (`deploy/docker-compose/one-url.yml`): services `entity-registry-api` and `read-side-api` (databases `entity_registry`, `read_side` in `one-url-db-init.sql`; `EVENT_TRANSPORT=kafka`; platform JWKS like the domain APIs; `/ready` healthchecks; loopback host ports printed as `ENTITY_REGISTRY_URL=` / `READ_MODELS_URL=`); the edge gets `ENTITY_REGISTRY_API_HOST` / `READ_MODELS_API_HOST`. `one-url-up.sh` generates one fingerprint key + key id per run (never printed, never on disk) for case-fir-api, dopams-api and social-media-api only, and registers the simulator's case-fir client with `cctns.person.identifiers.read`. `one-url-seed-user.cjs` gives the journey officer dopams `INTELLIGENCE_ANALYST` (subject writes), `entity-registry` reviewer + viewer, `read-models` viewer and one ACTIVE posting (role template `analyst`) at the state node `ap`. `apps/cctns-simulator/scripts/inject.ts` gives each new accused a synthetic valid mobile number (10 digits, 6–9 first). This report, `deploy-runbook.md`, the ADR row 5 note. | this commit; `p5-06.sh` (section 2) |

## 2. P5-06 oracle runs

| Run | Date | Result | Notes |
|---|---|---|---|
| 1, 2 | 2026-12-11 | RED (environment) | Docker Desktop's disk full; the stack could not start (B-P5-06-1, `blockers.md`). Static section green. |
| 3 | 2026-12-11 | RED | Stack up, every service healthy; P2/P3 journey, Playwright, P4 event journey green. Entity journey RED at `DOPAMS subject created through the edge` (403: `POST /api/v1/subjects` is guarded by INTELLIGENCE_ANALYST / SUPERVISORY_OFFICER / ADMINISTRATOR, `apps/dopams-api/src/routes/subject.routes.ts:225`, and the seed gave only INVESTIGATING_OFFICER). Fix: `one-url-seed-user.cjs` also grants dopams `INTELLIGENCE_ANALYST`. Aggregate: p5-01, 03, 04, 05 GREEN; **p5-02 RED** (`packages/api-integrations vitest (full suite)`, B-P5-04-1). |
| 4 | 2026-12-11 | RED only on aggregate p5-02 (B-P5-04-1) | Every stack and journey check GREEN (below). Aggregate: p5-01, 03, 04, 05 still GREEN; p5-02 RED on first run and retry (`packages/api-integrations vitest (full suite)`). |
| 5 | 2026-12-11 | RED only on the frozen-catalogue guard (B-P5-06-3) | After operator amendment 1.4.1 (`61d63b5`, fixes B-P5-04-1; api-integrations 64/64). Every stack, journey and scan check GREEN again (same journey lines as run 4). The only RED, in P5-06 and in each aggregate p5-01..05 (first run and retry): `platform catalogue files changed (G-P5-001)` — the guard diffs against `adr006-p5-base` and does not exempt operator catalogue amendments. Needs an oracle amendment. |
| 6 | 2026-12-11 | **GREEN** | After oracle amendment `f01c9bc` (the frozen-catalogue guard starts from the newest operator catalogue amendment). 190 ok lines; every stack, journey and raw-value scan check GREEN; aggregate p5-01, 02, 03, 05 still GREEN, p5-04 GREEN on retry (first run: `apps/platform-api vitest (full suite)` under load, the known flake the retry rule covers). Run by the operator directly (`bash docs/spec/pipeline-adr006-p5/checks/p5-06.sh`) because the driver had finished its verification of run 5 before the amendment landed. |

Run 4, the entity journey (`_entity_probe.mjs journey`), verbatim:

```
ok   an injected FIR has an accused person with a valid mobile number (inject.ts, D-P5-6)
ok   stack: case-fir observed the accused with one phone fingerprint
ok   DOPAMS subject created through the edge
ok   social-media actor created through POST /api/v1/actors
ok   the registry resolves all three source records
ok   4. three separate entities — nothing merged automatically (OD-1)
ok   candidate case-fir ~ dopams on the phone fingerprint
ok   5. officer accepts case-fir ~ dopams
ok   candidate social-media ~ (merged) entity on the handle fingerprint
ok   officer accepts the social-media candidate
ok   6. ADR exit: one person id resolves across case-fir (CCTNS), dopams and social-media
ok   Case360 for the FIR shows the accused linked to the DOPAMS subject and the social actor
ok   Search finds the FIR by its registration number
ok   officer reverts the first merge
ok   after revert the dopams subject is its own entity again
ok   entity_registry: no raw mobile, handle or name in any table
ok   read_side: no raw mobile, handle or name in any table
ok   case_fir: 703 entity.observed.v1 outbox rows, none with a raw value
ok   dopams: 1 entity.observed.v1 outbox rows, none with a raw value
ok   social_media: 1 entity.observed.v1 outbox rows, none with a raw value
ok   no raw value in any of 705 entity.observed.v1 messages
ok   no registry or read-side response carries the accused's phone fingerprint
ok   stack: merges audited by entity-registry
ok   stack: Case360 / Search reads audited
```

Also green in run 4: every static check, the stack services (kafka, cctns-simulator, case-fir-api, entity-registry-api,
read-side-api, kavach-worker running healthy), `up script does not print the fingerprint key`, the P2/P3 journey,
`Playwright one-URL journey green`, the P4 event journey, `no fingerprint in entity-registry-api / read-side-api logs`,
`down script removed the stack`.

**Aggregate p5-02 RED** is B-P5-04-1, outside this phase's files: the catalogue's `read-models` origin
(`packages/api-integrations/src/platform-catalogue/services.json:206`) still refs the deleted
`apps/platform-api/src/services/case-projection.ts`, so `platform-catalogue.services.test.ts` fails (1 of 64) and p5-02
runs that suite. **Resolved** by operator catalogue amendment 1.4.1 (`61d63b5`); p5-02 is GREEN in run 6.

## 3. Operator decisions (OD-1..4) and how they hold

| Decision | Where it is enforced | Proven by |
|---|---|---|
| **OD-1** every merge reviewed by an officer, reversible | the registry only inserts `merge_candidate` rows; a merge exists only after `POST /candidates/:id/accept` with a reason (reviewer role); `POST /merges/:id/revert` | P5-03 probe (no auto-merge even on an exact phone match); P5-06 journey: `4. three separate entities — nothing merged automatically (OD-1)`, accept, then `after revert the dopams subject is its own entity again` |
| **OD-2** only keyed fingerprints reach the registry | the api-core chassis is the only fingerprinter; the key lives only in the three producers; `entity.observed.v1` carries hex fingerprints, a key id and an age band | P5-01 (independent HMAC), P5-02 (no raw values on Kafka), P5-03 / P5-04 (no raw values in the databases), P5-06 scans of `entity_registry`, `read_side`, the three producer outboxes and every `entity.observed.v1` message for the journey's raw mobile, handle and names |
| **OD-3** exit domains CCTNS (accused via case-fir), DOPAMS subjects, social-media actors; forensic later | producers in case-fir, dopams, social-media only | P5-06 journey: `6. ADR exit: one person id resolves across case-fir (CCTNS), dopams and social-media` |
| **OD-4** Search in scope, from events, scope-filtered | `read_side.search_document` written by the consumers; SQL filter by the token's scope nodes | P5-04 probe (district A / B readers), P5-06 `Search finds the FIR by its registration number` |

## 4. Conformance results

From the committed baseline (`docs/spec/adr006-p0/conformance-baseline.json`, regenerated in P5-03 / P5-04;
`node scripts/check-platform-conformance.mjs --baseline --check` passes in the conformance test suite run by the oracles):

| Service | CF-TOKEN | CF-NO-LOCAL-LOGIN | CF-SCOPE | CF-HEALTH | CF-TRACE | CF-EVENT-ENVELOPE | CF-AUDIT | CF-NO-CROSS-DB |
|---|---|---|---|---|---|---|---|---|
| entity-registry | pass | pass | pass | pass | fail | pass | pass | unknown |
| read-models | pass | pass | pass | pass | fail | pass | pass | unknown |
| search | pass | pass | pass | pass | fail | pass | pass | unknown |

- **CF-TOKEN / CF-SCOPE**: both new services verify platform access tokens with the pinned authz verifier and filter by
  the token's scope with the authz scope helper (`apps/entity-registry-api/src/scope.ts:11`,
  `apps/read-side-api/src/scope.ts:12`). CI enforces the gates for `entity-registry` and `read-models,search`
  (`.github/workflows/ci.yml:255` and `:260`, `--enforce CF-TOKEN,CF-SCOPE,CF-HEALTH,CF-EVENT-ENVELOPE,CF-AUDIT,CF-NO-CROSS-DB`). The pre-existing CF-SCOPE gap of dopams,
  forensic, social-media and case-fir is unchanged (baseline summary: CF-SCOPE fail 4).
- **CF-NO-CROSS-DB `unknown`**: each service reads one database URL of its own; the static scan cannot attribute a
  generic `*_DATABASE_URL`. **CF-TRACE** is phase 7.

## 5. Limits and risks (R-P5-1..6)

| Risk | Mitigation in code | Proven | Still open |
|---|---|---|---|
| R-P5-1 real CCTNS may not expose unmasked identifiers | `cctns.person.identifiers.read` is a simulator contract; case-fir asks for it only when observations are on; without it name-key / age-band observations still flow | P5-02 (stub with identifiers), P5-06 (simulator) | an **integration requirement** for the real CCTNS connector (runbook §6); until then CCTNS accused give weak candidates only |
| R-P5-2 fingerprints are pseudonymous data; a leaked key makes 10-digit phones brute-forceable | key only in Secret Manager and the three producers (`--update-secrets` on those only, runbook §2.3 / §7.2); key id in every observation; registry / read side never hold it; no 64-hex value in registry / read-side logs | P5-03 / P5-06 log scans; P5-06 `up script does not print the fingerprint key` | rotation is manual (new version + key id + backfill); dopams / social-media may share the default compute SA (runbook §2.3 asks for own SAs) |
| R-P5-3 candidate volume swamps reviewers | queue lists strong-basis candidates by default; weak only with `?basis=weak\|all` | P5-03 probe | see the candidate volume observed below; production volume unmeasured until the backfills run |
| R-P5-4 scope vocabulary drift (`ps:<cd>` vs token paths) | one translation from the committed `ap-hierarchy.json` in both services; unknown nodes map to `ap` | P5-03 / P5-04 district probes; P5-06 journey with a state posting | a hierarchy change needs a redeploy of both services (the file is in the image) |
| R-P5-5 read-side rebuild needs replay | consumers are idempotent and version-gated; 31 d topic retention; seek-based rebuild and producer backfills in runbook §10.1 / §9 | P5-04 stale-replay checks | older than 31 d needs the backfills and a case-fir cursor reset (no case-fir backfill script) |
| R-P5-6 a wrong merge exposes another domain's record id in Case360 | ids only, no content; cross-domain records appear only after an officer's accept; revert restores; every decision audited | P5-06 journey (Case360 after accept, revert splits, `stack: merges audited by entity-registry`) | — |

**Candidate volume observed.** On the local stack (run 4) the producers emitted 705 `entity.observed.v1` messages
(703 from case-fir — the simulator's seeded and injected accused — 1 dopams subject, 1 social actor). The journey's two
strong candidates (phone, then handle) appeared on the default strong-basis queue within the probe's polling window.
The oracle does not count every open candidate, so the total queue size, in particular weak `name_age` pairs among
the 703 synthetic accused, was not measured. Production volume stays unmeasured until the backfills run (R-P5-3).

Other limits:
- **Local stack ≠ production transport.** The journey runs on Kafka; production runs Pub/Sub push. Same chassis and
  consumer code; the push path is proven only against the emulator (P5-03 / P5-04 suites).
- **dopams `mergeSubjects` / `unmergeSubjects`** use relations no migration creates (pre-existing, recorded in the
  P5-02 commit); their observations are tested on a throwaway database only.
- **B-P5-04-1** (`docs/spec/adr006-p5/blockers.md`): the catalogue's `read-models` origin still refs the deleted
  `apps/platform-api/src/services/case-projection.ts`, **resolved** by catalogue amendment 1.4.1 (`61d63b5`; ref now
  `apps/read-side-api/src/projections.ts`).

## 6. What remains (D-P5-7, out of scope)

- Forensic extracted entities as observations (OD-3: forensic comes later).
- Vehicle and account entity types beyond the schema.
- Probabilistic auto-merge — OD-1 forbids any auto-merge.
- Dashboards (`read-models` dashboard_view).
- Dropping `platform.platform_case` / `platform_case_link` (kept; no drop migration).
- The stale `scripts/__tests__/adr006-inventory.test.mjs` (5 failures at base).
- The api-core rate-limit scoping issue of the 2026-12-11 deploy record.
- Any cloud resource or deploy: nothing was created, deployed or connected to (G-P5-003). The runbook is for an
  operator; the deploy record gets its addendum when it runs.
- Catalogue consumers of `entity.resolved.v1` / `entity.linked.v1` other than the read side (dopams, forensic, kavach,
  IQW, Knowledge) do not consume yet.
