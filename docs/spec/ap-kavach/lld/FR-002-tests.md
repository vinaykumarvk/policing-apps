# Test Specification: FR-002 — CCTNS simulator schema and synthetic data
*Tier: 3 | Source LLD: `docs/spec/ap-kavach/lld/FR-002.md` | Suites: TS-FR002-UNIT-01, TS-FR002-UNIT-02, TS-FR002-PERF-01, TS-FR002-DB-01*

## Setup
- DB tests use the TH-DB-READY harness (`apps/cctns-simulator/vitest.config.ts` globalSetup `src/test-global-setup.ts`): fresh `kavach-db:dev` container (`deploy/kavach-db`), database `cctns_sim`, `scripts/bootstrap-roles.sql` then `npm --workspace apps/cctns-simulator run migrate`. In CI `DB_READY=false` fails the job.
- Env for DB tests: `CCTNS_SIM_MIGRATOR_DATABASE_URL`, `CCTNS_SIM_DATABASE_URL` (login `cctns_sim_app`), `CCTNS_QUERY_DATABASE_URL` (login `kavach_query_svc`), `CCTNS_TRUTH_DATABASE_URL` (login `kavach_eval_login`), `DATABASE_SSL=false`.
- Small dataset for unit/DB tests: `--seed 42 --firs 1000 --profile train` (dry run or loaded into a per-file database created from a template).

## Test cases

| TC | Scenario | Type | Input | Expected outcome |
|---|---|---|---|---|
| TC-001 | PRNG stream stability | Unit (`prng.test.ts`) | `stream(42,'train','careers')` first 5 `next()` | equals the 5 golden uint32 values committed in the test (computed once from the reference implementation) |
| TC-002 | Streams independent of order | Unit | draw 1 000 from `background` before vs after drawing from `careers` | identical `background` sequence |
| TC-003 | Poisson / normal / alias sanity | Unit | 100 000 draws each, λ = 0.5, 5, 50 | sample mean within 1 % of λ; alias frequencies within 1 % of weights |
| TC-004 | Verhoeff | Unit (`verhoeff.test.ts`) | known valid Aadhaar-format test vectors (e.g. `234123412346`), generated `uid_no` × 10 000 | validator accepts the vector; **0** generated numbers validate (THR-FR002-DETERMINISM `verhoeff_valid_ids = 0`) |
| TC-005 | Byte-identical output (AC-002-3) | Unit (`generator.test.ts`) | `--seed 42 --firs 1000 --profile train --dry-run` twice into two dirs | `MANIFEST.sha256` files identical **and** equal to `test/fixtures/golden-seed-42-firs-1000.sha256` |
| TC-006 | Different seed differs | Unit | seed 42 vs 43 | manifests differ |
| TC-007 | Load equals dry run | DB (`generator.test.ts`) | load seed 42 / 1 000 into DB, `dump-canonical.ts` | manifest equal to TC-005 |
| TC-008 | All 26 districts, both languages | DB | after TC-007 | `SELECT count(DISTINCT dist_cd) FROM cctns.m_district` = 26; every `t_person.name_te` matches `[ఀ-౿]`; every `name_en` matches `^[A-Za-z .]+$`; each district has ≥ 1 FIR |
| TC-009 | Schema copy cannot drift | Unit | sha256 of `migrations/001_cctns_schema.sql` vs `docs/spec/ap-kavach/data-model/schema-cctns-sim.sql` | equal |
| TC-010 | Migrations idempotent | DB | run `migrate` a second time | prints `Applied 0 new migration(s)`; `_migrations` has 5 rows (001–005) |
| TC-011 | Child insert bumps FIR (F-011) | DB (`child-bump.test.ts`) | as `cctns_sim_app`: insert FIR (v1), then `INSERT t_arrest` in a new txn | FIR `record_version` = 2; `cctns_outbox.fir_change` has rows (v1 INSERT, v2 UPDATE) |
| TC-012 | Appeal bumps via disposal | DB | insert `t_appeal` for an existing disposal | FIR version +1, one new outbox row |
| TC-013 | Bulk-load flag skips bump | DB | in one txn as owner: `SET LOCAL cctns.bulk_load='on'`, insert FIR + 3 children | `record_version` = 1, exactly 1 outbox row |
| TC-014 | Rolled-back child leaves nothing | DB | `BEGIN; INSERT t_arrest …; ROLLBACK` | version and outbox unchanged |
| TC-015 | Comments cover every column (CAV-B10) | DB | query below | 0 rows |
| TC-016 | Data dictionary regenerates | DB | `npm --workspace apps/cctns-simulator run dictionary -- --check` | exit 0 (committed `docs/data-dictionary.md` equals regenerated) |
| TC-017 | Hierarchy file reproducible | Unit | `build-hierarchy -- --check` | exit 0; 26 districts; total stations 880–940; every path matches `^ap\.(rng|cpt)_[a-z]+\.dst_28\d{2}\.sdv_28\d{4}\.cir_28\d{6}\.ps_28\d{6}$` for station nodes; ~1 % `coords_withheld` (between 5 and 15 stations) |
| TC-018 | station_scope matches hierarchy | DB | after load | every `m_police_station.ps_cd` has a `cctns_scope.station_scope` row whose `node_path` equals the hierarchy file path |
| TC-019 | Calibration — head mix (AC-002-7) | Unit (`calibration.test.ts`) | dry run seed 42, `--firs 100000` | for every leaf with reference share ≥ 1 %: `|gen−ref|/ref ≤ 0.10`; leaves < 1 %: `|gen−ref| ≤ 0.001`; FAILS if `calibration.json` source starts with `FALLBACK` |
| TC-020 | Calibration — monthly | Unit | same | per calendar month `share_gen / (days-weighted monthly_index share)` within ±10 %; result `NOT_CALIBRATED` (reported, not failed) while `monthly_index.source = "ASSUMPTION"` |
| TC-021 | Planted truth present (AC-002-6) | DB (`truth.test.ts`) | after TC-007 | `generator_run` 1 row (run_id = derived UUID); `repeat_offender` count = R careers in plan; `hotspot` = 78 rows (3 × 26); `anomaly_station_week` > 0 |
| TC-022 | Repeat-offender label consistent | DB | query below | 0 violating persons in each direction |
| TC-023 | Hotspot FIRs inside radius | DB | for each hotspot, its planted FIRs (from generator plan export `--dry-run` sidecar `plan.json`) | every occurrence within `radius_m` of centre; dates within `active_from…active_to` |
| TC-024 | Anomaly spike size | Unit | plan export | every planted cell's spike = `max(8, ceil(5√λ))` |
| TC-025 | Train vs holdout params differ; holdout after train | Unit | plans for both profiles | `params` differ in the keys listed in LLD §5.9; min holdout `fir_reg_dt` (excluding prior FIRs) ≥ 2025-01-01 > max train date |
| TC-026 | Planted signal learnable (guard for THR-MODEL-RISK) | Unit (`planted-signal.test.ts`) | train seed 42 `--firs 60000`, holdout seed 43 `--firs 20000` dry runs; features per FR-010 §6.4 computed in TS; logistic regression (simple IRLS in test code) | holdout precision ≥ 0.80 and recall ≥ 0.75 at the threshold chosen on train for precision ≥ 0.85 |
| TC-027 | No real identifiers (AC-002-5) | DB | query below | 0 mobile numbers not starting with `5`; 0 Verhoeff-valid `uid_no` |
| TC-028 | Truth isolation (TS-FR002-DB-01) | DB (`truth-isolation.test.ts`) | `SELECT 1 FROM cctns_truth.repeat_offender LIMIT 1` as `cctns_sim_app`, as `kavach_query_svc` (after `SET ROLE kavach_query`) | both fail with SQLSTATE 42501; as `kavach_eval_login` succeeds |
| TC-029 | Refuse duplicate run | DB | run the same seed/profile twice | second run exit 3, row counts unchanged |
| TC-030 | Invalid CLI args | Unit | `--firs 10`, `--profile test`, `--seed -1` | exit 2 with `ERROR: --firs`, `ERROR: --profile`, `ERROR: --seed` |
| TC-031 | Plan too dense | Unit | `--firs 1000` with planted count > 800 (forced by test param override) | exit 2 `ERROR: --firs too small for planted structure` |
| TC-032 | Load performance (AC-002-4, TS-FR002-PERF-01) | Performance | fresh DB, 4 vCPU runner | `time npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 100000 --profile train` real ≤ 30 min |
| TC-033 | Injector commit / rollback | DB | `inject.ts --count 20 --per-minute 600 --rollback-ratio 0.25 --seed 7` | every `COMMITTED` line has an outbox row; no FIR with a `ROLLED_BACK` reg number exists; outbox rows only for committed FIRs |
| TC-034 | BNS vs IPC by date | DB | query below | 0 FIRs registered ≥ 2024-07-01 with an IPC section; 0 before with a BNS section |

## SQL invariant queries (each must return 0)
```sql
-- TC-015 every cctns column commented
SELECT c.table_name, c.column_name FROM information_schema.columns c
  JOIN pg_class t ON t.relname = c.table_name JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = c.table_schema
  LEFT JOIN pg_description d ON d.objoid = t.oid AND d.objsubid = c.ordinal_position
 WHERE c.table_schema = 'cctns' AND d.description IS NULL;
-- TC-022 label = "accused in >= 2 FIRs within 365 days" (per profile run)
WITH acc AS (SELECT fp.person_id, f.fir_reg_dt FROM cctns.t_fir_person fp JOIN cctns.t_fir_registration f USING (fir_id) WHERE fp.role_cd='ACC'),
rep AS (SELECT DISTINCT a.person_id FROM acc a JOIN acc b ON a.person_id=b.person_id AND b.fir_reg_dt > a.fir_reg_dt AND b.fir_reg_dt <= a.fir_reg_dt + interval '365 days')
SELECT person_id FROM rep EXCEPT SELECT person_id FROM cctns_truth.repeat_offender
UNION ALL
SELECT person_id FROM cctns_truth.repeat_offender EXCEPT SELECT person_id FROM rep;
-- TC-027
SELECT person_id FROM cctns.t_person WHERE mobile_no IS NOT NULL AND mobile_no !~ '^5[0-9]{9}$';
-- TC-034
SELECT f.fir_id FROM cctns.t_fir_registration f JOIN cctns.t_fir_act_section s USING (fir_id)
 WHERE (f.fir_reg_dt >= '2024-07-01' AND s.act_cd = 'IPC1860') OR (f.fir_reg_dt < '2024-07-01' AND s.act_cd IN ('BNS2023','BNSS2023'));
-- referential sanity
SELECT fir_id FROM cctns.t_fir_registration WHERE occ_geo_prec_cd = 'O' AND (occ_lat IS NULL OR occ_long IS NULL);
SELECT fir_id FROM cctns.t_fir_registration WHERE occ_geo_prec_cd <> 'O' AND (occ_lat IS NOT NULL OR occ_long IS NOT NULL);
SELECT f.fir_id FROM cctns.t_fir_registration f LEFT JOIN cctns.t_crime_details c USING (fir_id) WHERE c.fir_id IS NULL;
SELECT fir_id FROM cctns.t_fir_registration WHERE fir_reg_num !~ ('^' || ps_cd || '/[0-9]{4}/[0-9]{5}$');
SELECT f.fir_id FROM cctns.t_fir_registration f WHERE fir_status_cd = 'CS' AND NOT EXISTS (SELECT 1 FROM cctns.t_final_report r WHERE r.fir_id=f.fir_id AND r.report_type_cd='CS');
-- outbox completeness after load: one row per FIR at version 1
SELECT f.fir_id FROM cctns.t_fir_registration f LEFT JOIN cctns_outbox.fir_change o ON o.fir_id=f.fir_id AND o.record_version=1 WHERE o.fir_id IS NULL;
```

## Verification commands
```bash
npm --workspace apps/cctns-simulator run test -- prng verhoeff generator          # TS-FR002-UNIT-01 (TC-001..010, 017, 029..031)
npm --workspace apps/cctns-simulator run test -- calibration truth planted-signal   # TS-FR002-UNIT-02 (TC-019..026)
npm --workspace apps/cctns-simulator run test -- child-bump truth-isolation        # TS-FR002-DB-01 + F-011 (TC-011..016, 018, 027, 028, 033, 034)
time npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 100000 --profile train   # TS-FR002-PERF-01 (TC-032)
npm --workspace apps/cctns-simulator run build-hierarchy -- --check && npm --workspace apps/cctns-simulator run dictionary -- --check
```

## Coverage checklist
- [x] Happy path (TC-005, 007, 021) · [x] determinism + golden (TC-005..007) · [x] validation (TC-030, 031) · [x] DB triggers valid + rollback (TC-011..014) · [x] isolation/permissions (TC-028) · [x] boundary (TC-019 small shares, TC-025 period boundary) · [x] concurrency: duplicate run (TC-029) · [x] performance (TC-032) · [x] SQL invariants defined
