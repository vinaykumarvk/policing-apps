# AP KAVACH P03 — escalation: oracle conflicts in FR-002 (calibration, learnability)

*Branch `ap-kavach-p03` (sandbox, not pushed), based on `feat/ap-kavach-p01` @ `1047793`. Date 2026-12-02. Executor: phase-executor (Claude Opus 5.5).*
*Status: **OPEN — needs a spec-owner decision.** The executor did not edit any oracle (requirements, contracts, LLDs, data model, acceptance, plan, pipeline) and did not tune generator parameters.*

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
