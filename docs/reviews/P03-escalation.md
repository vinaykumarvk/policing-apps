# AP KAVACH P03 — escalation: oracle conflicts in FR-002 (calibration, learnability)

*Branch `ap-kavach-p03` (sandbox, not pushed), based on `feat/ap-kavach-p01` @ `1047793`. Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Status: **RESOLVED (round 5, AM-002-10): checks/p03.sh GREEN 2026-12-02 (`p03-20261202-191454`); TC-026 on fresh holdout seed 44: precision 0.897, recall 0.867.** Earlier status: RE-OPENED after amendments AM-002-1..5 (cb4fa76): the amended parameters are implemented, but generation itself now fails at N = 1 000, 60 000 and 100 000. See "Outcome of the amendments" at the end.** Original status: OPEN — needs a spec-owner decision. The executor did not edit any oracle (requirements, contracts, LLDs, data model, acceptance, plan, pipeline) and did not tune generator parameters.*

## Summary

`checks/p03.sh` is GREEN on every criterion except **P03-X2**, which is RED because of exactly two test cases out of
115. Both test cases are written as the LLD specifies them and both fail because of the LLD's own parameters:

| ID | Blocking | Failing oracle | Contradicts |
|---|---|---|---|
| E-1 | yes | FR-002-tests TC-019 (THR-FR002-CALIBRATION, AC-002-7, AT-FR002-13) | LLD FR-002 §5.3 step 4 + §5.9 career parameters, combined with the real NCRB 2022 AP shares that §4.5 requires |
| E-3 | yes | FR-002-tests TC-026 (learnability guard for THR-MODEL-RISK) | LLD FR-002 §5.9 "learnability evidence", combined with the FR-010 §6.4 unit/feature definition |
| E-2 | no (interpretation; affects the golden hash) | FR-002-tests TC-005/TC-031 (`--firs 1000` must work) | LLD FR-002 §5.3 steps 5–6: hotspot and anomaly volumes are not scaled with N |
| E-4 | no (acceptance only, not part of p03.sh) | AT-FR002-02, -03, -10, -16 | LLD FR-002 §4.2, §5.1, §5.4, §5.6, FR-002-tests TC-017/TC-027/TC-030 |
| E-5 | no (contract notes) | api.openapi.yaml | — |

The escalate_when rule "An oracle … contradicts another" applies to E-1 and E-3. The remediation budget was not
used for parameter tuning: changing §5.9 values would edit the specified generator, and tuning against the holdout
is forbidden (FR-010 O-2).

## E-1 — TC-019 cannot pass with the §5.9 career parameters and the real AP head mix

**Evidence.** `npm --workspace apps/cctns-simulator run test -- calibration`, seed 42, `--firs 100000`, train
(`src/__tests__/calibration.test.ts:30`):

```text
PRP_THF: reference 6.13 %, generated 9.09 %
PRP_VTH: reference 4.07 %, generated 6.14 %
PRP_BUR: reference 3.05 %, generated 4.54 %
PRP_ROB: reference 0.22 %, generated 0.35 %
```

All the other 18 leaves pass. The generator card (`apps/cctns-simulator/GENERATOR_CARD.md`) has the full table.

**Cause.** `calibration.json` now holds the NCRB *Crime in India 2022* Andhra Pradesh counts (Vol I Table 1A.4 /
1A.5, transcribed with table, column and page for each leaf; O-3 confirmation pending). In AP, property crime is
**13.5 %** of the mapped total. Road accidents are 29.5 % and hurt is 21 %. The LLD fallback assumed PRP at 27 %.
LLD §5.3 step 4 plants `P = round(0.35 N)` careers. Each career's index FIR is a PRP leaf with
p(PRP | N) = 0.30 or p(PRP | R) = 0.75. This gives:

- Career index FIRs alone: 35 000 × (0.8 × 0.30 + 0.2 × 0.75) ≈ 13 650 PRP FIRs = **13.65 % of N**. That already
  equals the whole PRP target.
- On top of that come neutral planted FIRs (R extras, priors), one third of hotspots (PRP/BOD/CAW cycle) and one sixth
  of anomalies. Planted PRP ends near 20.8 % of N.
- Residual calibration (D-12) can only *add* background FIRs. It cannot remove over-planted ones, so the PRP leaves
  land about 48–51 % above their reference.

No transcription choice fixes this. Using only rash driving causing hurt (Sec. 279 r/w 337/338) for RTA_INJ instead
of the 279 total still leaves PRP at about 16 % of the reference mix.

**Options for the amendment** (spec owner decides; none applied):
1. Express the PRP career signal as a *ratio* and solve p(PRP | N) so that the planted mix keeps the reference
   marginal. For example, p(PRP | N) ≈ 0.04 and p(PRP | R) ≈ 0.40 keep the R/N contrast. This changes §5.9, so the
   TC-026 margins must be re-checked.
2. Judge calibration on background FIRs only, or allow the PRP head a documented tolerance. This changes
   THR-FR002-CALIBRATION / AC-002-7.
3. Lower `careers_per_fir` (0.35 N) so that planted FIRs are a smaller share of N.

## E-3 — TC-026 learnability: holdout recall 0.636 < 0.75

**Evidence.** `npm --workspace apps/cctns-simulator run test -- planted-signal`
(`src/__tests__/planted-signal.test.ts:154`):

```text
[TC-026] train units 32895, holdout units 10822, threshold 0.5, holdout precision 0.881, recall 0.636
```

Units, label and the 14 features follow LLD FR-010 §6.4 exactly. The threshold is selected per §6.4: time-ordered
80/20, lowest threshold with validation precision ≥ 0.85 maximising recall, then refit. The diagnostic run (scratch
probe, same code) shows the train set **in-sample** reaches only recall ≈ 0.70 at precision 0.84 and recall 0.66 at
precision 0.90. So the limit is not a holdout shift. Holdout precision itself passes.

**Likely cause.** §5.3 step 4 puts co-accused persons on the career's index FIR. A co-accused of an R career is
therefore a negative unit whose FIR-level features match the R career's: head, `weapon`, `night`, and
`co_accused = 1`. Measured feature means: `co_accused` is 0.76 for positives and **0.60 for negatives**. Only
`prior_366_1095` (0.68 vs 0.02) and age separate the classes. The §5.9 "design-time simulation" (precision
0.83–0.86, recall 0.77–0.81) cannot be reproduced from the LLD text. It probably did not include co-accused as units.

**Options:** (a) the FR-010 §6.4 unit excludes persons whose index FIR is another career's index FIR (co-accused);
(b) co-accused draw their own FIR-independent features; (c) restate the TC-026 / THR-MODEL-RISK margins. This
interacts with E-1 option 1.

## E-2 — interpretation used: planted volumes scale with N below 100 000 FIRs

§5.3 steps 5–6 fix the hotspot intensity at Poisson(3)/week (78 hotspots × 16–40 weeks) and the anomaly rate at
0.002 with spike ≥ 8. Neither depends on N. At `--firs 1000` that plants about 19 000 FIRs, so the step 7 guard
`N_bg ≥ 0.2 N` would refuse **every** small run. That contradicts TC-005 (golden seed 42 / 1 000), TC-007 and
TC-031 ("with planted count > 800 forced by a test override", which implies the default fits).
**Implemented** (`src/generator/careers.ts` `planted_volume_reference_firs`, `planting.ts`): hotspot intensity and
anomaly rate × `min(1, N / 100 000)`. The §5.9 values apply unchanged at N ≥ 100 000, which covers the demo and NFR
dataset and the 450 k / 150 k evaluation datasets. The factor is recorded in `generator_run.params`
(`planted_volume_scale`) and in the card. **Needs ratification.** The golden hash
`test/fixtures/golden-seed-42-firs-1000.sha256` depends on it.

## E-4 — acceptance cases that contradict the LLD (not run by p03.sh; implementation follows the LLD)

| Acceptance | Says | LLD / test spec says (implemented) |
|---|---|---|
| AT-FR002-03 | 0 stations without coordinates | §4.2 step 4: 1 % `coords_withheld` (TC-017: 5–15); generated 10 of 901 |
| AT-FR002-10 | phones in the +91 90000 0xxxx block; PAN 4th char X; vehicle AP 00; IFSC TEST | §5.6 / D-11: mobile `5` + 9 digits (TC-027); the DDL has no PAN, vehicle or bank columns |
| AT-FR002-16 | `--firs 10` is a valid run that loads 10 FIRs | §5.1: `--firs` 1000..2000000; TC-030: `--firs 10` → exit 2 |
| AT-FR002-02 | every occurrence point within 3 km of its station | §5.4: station + normal(0, radius_km/2) km per axis with radius 2–6 km; hotspot FIRs scatter around a centre up to ~1 km sd from a station. Points beyond 3 km are expected |
| AT-FR002-13 | every month within ±10 % | handled by LLD A-3 (NOT_CALIBRATED while `monthly_index.source = ASSUMPTION`) |

## E-5 — contract notes (no action taken)

- `contracts/api.openapi.yaml:501`: a duplicate mapping key (`required:` twice, outside the cctns operations).
  `yaml` rejects it by default; `scripts/extract-openapi.ts` parses with `uniqueKeys: false` (last wins, as PyYAML in
  `validate.py`).
- `cctnsGetFir` documents no `400`, but LLD FR-003 §4.4 and §8 drive `firId=abc → 400 VALIDATION_ERROR`. The
  contract suite validates that body against `ApiError` in a separate case.
- The simulator also answers `GET /cctns/v1/health` (same body as `/health`, no auth, no fault injection), because
  `checks/p03.sh` polls `${CCTNS_SIM_BASE_URL}/health` before the contract run. The alias is not in
  api.openapi.yaml / auth-matrix. Either add it to the contract or change the check's probe to `/health`.

## What is needed to close P03

1. A decision on E-1 and E-3. These are amendments to LLD FR-002 §5.9 / FR-010 §6.4 / THR-FR002-CALIBRATION, owned
   by the spec author. The executor then re-runs the generator, regenerates the golden fixture and the card, and
   re-runs the check.
2. Ratification of the E-2 interpretation, or a replacement rule.
3. Optional: acceptance amendments for E-4 and a contract fix for E-5.

## Outcome of the amendments (merge of cb4fa76, LLD FR-002 §12) — re-opened 2026-12-02

The amendments are implemented as written:
- AM-002-1: `p_index_head_prp` train R 0.40 / N 0.04. Holdout R 0.364 / N 0.04, using the §5.9 rule "holdout = N + 0.9 × gap", because §12 gives train values only. The pre-calibration guard is in `src/generator/background.ts`: CLI exit 3 with `ERROR: PLANTED_EXCEEDS_REFERENCE: …` and the leaf list.
- AM-002-2: co-accused of R careers are class R with p 0.5 and get their own extras and prior, index = the shared FIR (`src/generator/careers.ts`).
- AM-002-3: N-scaling kept.
- AM-002-5: the `/cctns/v1/health` alias is removed.

The generator **can no longer produce the specified datasets**. Measured with seed 42 / train unless stated (scratch probe `planted vs N`):

| Run | Planted FIRs / N | Outcome |
|---|---|---|
| `--firs 1000` (golden, D-SIM-1K) | 0.831 (careers 629, hotspots 66, anomalies 136) | exit 2 `--firs too small for planted structure` (N_bg < 0.2 N) |
| `--firs 60000` (TC-026 train) | 0.801 | exit 2 (same) |
| `--firs 100000` (demo/NFR, P03-X5, TC-019) | 0.799 | passes the N_bg check, then exit 3 `PLANTED_EXCEEDS_REFERENCE`: PRP_DAC (planted 33 vs ref 36.6), CAW_CRU (8 136 vs 8 934), ECO_CHT (4 803 vs 4 554), ECO_FRG (205 vs 199), ECO_CYB (308 vs 312) |
| holdout seed 43 `--firs 20000` | 0.687 | generates; head mix PASS (PRP_THF 6.30 vs 6.36 %, PRP_BUR 3.13 vs 3.17, PRP_VTH 4.13 vs 4.23, PRP_ROB 0.24 vs 0.23, PRP_DAC 0.03 vs 0.04) |

Causes:
1. AM-002-2 adds about 0.2 × 0.75 × 1.3 × 0.5 ≈ 0.1 R co-accused careers per career. Each brings 1 + Poisson(0.6) extras and a 0.75 prior, so planted rises from 0.72 N to 0.80 N, past the step-7 guard of 0.8 N.
2. With p(PRP) ≈ 0.11 overall, about 89 % of index FIRs now draw from the non-PRP calibrated shares. §5.3 step 6 anomalies plant the same number of cells per top head (spike floor 8), so ECO (reference 5 %) gets about 1/6 of the 12.7 k anomaly FIRs. Together these exceed 0.9 × reference for ECO_CHT/FRG/CYB, CAW_CRU and PRP_DAC.

Because of the 100 k exit, TC-019 cannot be evaluated at its specified size. PRP is fixed in principle: the holdout run above shows all PRP leaves within ±3 %. TC-026 was **not evaluated**: its train dataset (60 k) cannot be generated, so no holdout evaluation was spent. No parameter was tuned.

Decision needed (any one is enough to unblock; none applied):
- (a) Lower `careers_per_fir` from 0.35, so planted is about 0.65 N at most.
- (b) Allocate anomaly cells per head in proportion to p(h|d) instead of uniformly.
- (c) Relax the step-7 guard (0.2 N) and the AM-002-1 guard (0.9) for small leaves.

The check (`p03-20261202-162356`) is RED on X2, X3 and X5 (all generation failures); X1, X4, X6 and G are ok. The golden fixture and `GENERATOR_CARD.md` were **not** regenerated, because the seed-42 runs exit non-zero; they still show the pre-amendment generator.

## Round 2 (AM-002-6, AM-002-7; merged 2026-12-02) — still OPEN

Implemented:
- AM-002-6: the anomaly planting probability per cell is `anomaly_rate × 6 × p(h|d)` (`src/generator/planting.ts`).
- AM-002-7: `scripts/choose-careers.ts` runs a deterministic search on train seed 42 / 100 000 (`--check` guards the fixed value).

| careers_per_fir | 0.35 | 0.34 | 0.33 | 0.32 | 0.31 | 0.30 | 0.29 | 0.28 | 0.27 | **0.26** |
|---|---|---|---|---|---|---|---|---|---|---|
| planted / N | 0.800 | 0.783 | 0.765 | 0.747 | 0.731 | 0.714 | 0.695 | 0.678 | 0.661 | **0.643** |
| leaves over 0.9 × ref | PRP_DAC | PRP_DAC | PRP_DAC | – | – | – | – | – | – | – |

**Chosen: 0.26** (planted 0.6431 N). It is fixed in `paramsFor()` and recorded in `params.careers_per_fir` and the card.
- **TC-019 at its specified size (seed 42, 100 000, train): PASS.** The worst leaves as a fraction of their tolerance:
  OTH_NDP 1.070 vs 1.039 % (3.0 % rel, 30 % of the tolerance); CAW_RAP 0.486 vs 0.464 % (0.02 pp, 22 %); CAW_POC
  1.570 vs 1.595 % (1.6 % rel); PRP_VTH 4.029 vs 4.073 %; BOD_ATM 1.218 vs 1.206 %. PRP leaves: THF 6.16 vs 6.13,
  BUR 3.04 vs 3.05, VTH 4.03 vs 4.07, ROB 0.23 vs 0.22, DAC 0.03 vs 0.04.
- P03-X5: 100 k generates and loads in 18 s.

**New blocker: the per-run AM-002-1 guard trips at small N.** Small leaves have only single-digit reference counts,
so sampling noise alone exceeds 0.9 × reference. This is a property of the guard, not of the parameters:

| Run | Result |
|---|---|
| seed 42 / 1 000 / train (D-SIM-1K, golden fixture, TC-005/007, test DBs, `npm start`) | exit 3: PRP_ROB 2 vs ref 2.2, OTH_NDP 13 vs 10.4, OTH_MIS 9 vs 9.7 |
| seed 43 / 20 000 / holdout (TC-026 evaluation set) | exit 3: OTH_ARM 8 vs ref 6.9 |
| seed 43 / 1 000 / train | exit 3 (BOD_KID, PRP_ROB, CAW_ASL, CAW_POC, …) |
| seed 42 / 2 000, 5 000, 6 000 train; seed 42 / 1 000 holdout; seed 42 / 60 000 train | generate |

As a result, **TC-026 was not evaluated**. The test errored while generating the holdout, before any score or label
was computed, so the single holdout evaluation is still unspent. The golden fixture could not be regenerated (it still
shows the pre-amendment generator). Check `p03-20261202-162652`, run on fresh containers with the dev DB dropped first:
X1, X5, X6 and G ok; X2 (9 failed / 26 passed / 80 skipped), X3 and X4 RED, all from the seed-42 / 1 000 exit 3.

Decision needed: limit the AM-002-1 guard to leaves whose reference count is ≥ some minimum, or to runs with
N ≥ 100 000 (where it was designed), or apply it with a sampling tolerance, e.g. planted ≤ 0.9 × ref + 3√ref.
Also: `contracts/api.openapi.yaml` v2 now documents `400` for cctnsGetFir. openapi.yaml was regenerated and the
contract suite has the matching driver.

## Round 3 (AM-002-8; merged 2026-12-02) — RE-OPENED on TC-026

Implemented: the run-time guard is now planted per leaf ≤ 0.90 × ref + 3 × √ref, at every N
(`src/generator/background.ts`). careers_per_fir stays 0.26. Every dataset generates (seed 42: 1 k/2 k/5 k/6 k/60 k/
100 k train; seed 43: 1 k train and 20 k holdout). The golden fixture was regenerated (manifest sha256 `e0e25eb4…`),
and so was `GENERATOR_CARD.md` (head mix PASS).

**TC-026, holdout evaluated once (train seed 42 / 60 000, holdout seed 43 / 20 000): precision 0.940, recall 0.613.**
Train had 24 359 units and the holdout 8 154. The threshold chosen on train per FR-010 §6.4 was 0.80. Precision passes
(≥ 0.80) but recall does not (needs ≥ 0.75). Per the instruction, no parameter was changed afterwards.

Check `p03-20261202-163033` (fresh containers, dev DB rebuilt from scratch):

| Criterion | Result |
|---|---|
| P03-X1 | ok |
| P03-X2 | **RED**: 114/115 pass; only TC-026 fails |
| P03-X3 | ok (15/15) |
| P03-X4 | ok (27/27, incl. the new cctnsGetFir 400 driver) |
| P03-X5 | ok (17 s) |
| P03-X6 | ok (verify.sh 233/0, validate.py PASS) |
| P03-G | ok |

Open for the spec owner: the planted repeat-offender signal is now too weak for THR-MODEL-RISK. Precision is high, but
the train-side precision ≥ 0.85 threshold rule (0.80) leaves recall at 0.61. The options are FR-002 §5.9 /
FR-010 §6.4 / THR-MODEL-RISK decisions; the holdout was already evaluated once, so any re-assessment needs a new
holdout seed or an explicit waiver.

## Round 4 (AM-002-9; merged 2026-12-02) — STOPPED before seed 44: AM-002-7 no longer holds

Train-only design search (`scripts/choose-prior.ts`, seed 42 / 60 000, time-ordered 80/20 split within train, FR-010 §6.4 threshold rule):

| R extra FIRs | p(prior\|R) | threshold | precision | recall | ≥0.85 / ≥0.80 |
|---|---|---|---|---|---|
| 1 + Poisson(0.6) | 0.80 | 0.51 | 0.858 | 0.484 | no |
| 1 + Poisson(0.6) | 0.85 | 0.52 | 0.858 | 0.508 | no |
| 1 + Poisson(0.6) | 0.90 | 0.39 | 0.851 | 0.668 | no |
| 1 + Poisson(0.6) | 0.95 | 0.17 | 0.870 | 0.784 | no |
| 1 + Poisson(1.0) | 0.80 | 0.48 | 0.869 | 0.481 | no |
| 1 + Poisson(1.0) | 0.85 | 0.38 | 0.857 | 0.547 | no |
| 1 + Poisson(1.0) | 0.90 | 0.33 | 0.877 | 0.680 | no |
| 1 + Poisson(1.0) | **0.95** | 0.21 | **0.868** | **0.809** | **OK** |

**Chosen: p(prior|R) = 0.95 and R extras 1 + Poisson(1.0)**, set in `paramsFor()`. Holdout uses the drift rule:
p(prior|R) = 0.04 + 0.9 × (0.95 − 0.04) = 0.859, extras unchanged.

**AM-002-7 re-check fails.** With careers_per_fir = 0.26, train seed 42 / 100 000 now plants **0.6947 N > 0.65 N**.
The extra priors and extra FIRs add planted volume. The AM-002-8 guard still passes (no leaf over) at 100 k, 60 k and
1 k train and at the 20 k seed-44 holdout, and N_bg ≥ 0.2 N holds everywhere (0.709 N at 1 k). Per the instruction, I
did not change careers_per_fir. **TC-026 was not evaluated, so seed 44 is unspent.** The golden fixture and the card
were not regenerated: the committed fixture and card are from round 3 and no longer match the generator. The p03.sh
check was not re-run. No p03-* containers exist.

Decision needed: either re-run the AM-002-7 search with the AM-002-9 parameters (it would choose a smaller
careers_per_fir, which changes the planted signal again and so needs a fresh train-CV confirmation), or raise the
0.65 N ceiling to ≥ 0.70 N.

## Round 5 (AM-002-10; merged 2026-12-02) — RESOLVED

- The planted ceiling is now 0.70 N (`scripts/choose-careers.ts` `PLANTED_CEILING`; `--check` verifies the fixed
  value). With careers_per_fir 0.26, train seed 42 / 100 000 plants **0.6947 N**. No leaf is over 0.9 × ref under
  the strict AM-002-7 rule, the AM-002-8 run-time guard passes on every dataset, and the AM-002-9 values are unchanged.
- The golden fixture was regenerated (seed 42 / 1 000 manifest sha256 `3c69cb74…`). `GENERATOR_CARD.md` was
  regenerated (head mix PASS). It records careers_per_fir 0.26 with the 0.70 N ceiling, the AM-002-9 values, and that
  seed 43 is retired for TC-026.
- **TC-026, evaluated once on fresh holdout seed 44 / 20 000: precision 0.897, recall 0.867.** The threshold, chosen on
  train per FR-010 §6.4, was 0.21; there were 24 262 train units and 8 103 holdout units. PASS (needs ≥ 0.80 / ≥ 0.75).
- `checks/p03.sh` on fresh containers (`p03-20261202-191454`): **GREEN**.
  - X1 ok; X2 115/115; X3 15/15; X4 27/27.
  - X5: 100 000 FIRs in 20 s.
  - X6: verify.sh 233 passed / 0 failed, and validate.py PASS.
  - G ok.

  All p03-* containers were removed afterwards.
