# CCTNS simulator — generator card

Run `5b3f7207-a684-55af-82b9-6eee32e01efd` · seed 42 · profile `train` · --firs 100000 · generator_version 1

## Purpose
Synthetic stand-in for the Andhra Pradesh CCTNS (NCRB IIF-1 … IIF-7) used to build and evaluate AP KAVACH (BR-G1). Every person, name, address, phone and identifier is synthetic; no real person is represented. Aadhaar-like numbers fail the Verhoeff check; mobile numbers use the unallocated `5` series. Caste, religion and community fields are absent (BR-G7).

## Sources and assumptions
- Crime-head mix: NCRB, Crime in India 2022 (published Dec 2023), state-wise tables, Andhra Pradesh row, I = cases registered in 2022. Volume I Table 1A.4 (IPC crimes, PDF pp.46-91) and Table 1A.5 (SLL crimes, PDF pp.92-115); https://www.ncrb.gov.in/uploads/nationalcrimerecordsbureau/custom/1701607577CrimeinIndia2022Book1.pdf . Transcribed 2026-12-02 by the P03 executor; operator confirmation pending (FR-002 O-3). Leaf share = mapped NCRB count / total of all mapped heads (133910).
- Monthly seasonality: ASSUMPTION (no published monthly AP source; FR-002 O-1) — reported NOT_CALIBRATED
- District populations: 2011 Census aggregated to the 2022 districts (approximate, relative weights only); HQ coordinates approximate public values.
- District × head tilt: none (all 1.0, no published district mix transcribed).
- Planted-volume scale: hotspot intensity and anomaly rate × min(1, N / 100000) = 1 for this run (interpretation recorded in docs/reviews/P03-escalation.md E-2).
- careers_per_fir = 0.26: AM-002-7 design-time search (scripts/choose-careers.ts) — largest value in 0.20..0.35 with train seed 42 / 100 000 planting ≤ 0.65 N and every leaf ≤ 0.90 × reference (strict AM-002-7 rule); fixed for all profiles and sizes. AM-002-10 keeps 0.26 and raises the planted ceiling to 0.70 N. Run-time guard (AM-002-8): planted per leaf ≤ 0.90 × reference + 3 × √reference.
- Repeat-offender signal (AM-002-9, chosen on train only by scripts/choose-prior.ts, train-CV precision 0.868 / recall 0.809): p(prior|R) 0.95 (holdout 0.859 by the drift rule), R extra FIRs 1 + Poisson(1.0). TC-026 holdout: seed 44 / 20 000; seed 43 is retired for TC-026 (evaluated once before AM-002-9).
- Index-head PRP odds (AM-002-1): train R 0.40 / N 0.04; holdout R = N + 0.9 × (R − N) = 0.364 (the §5.9 holdout signal rule). Co-accused of R careers are class R with p 0.5 (AM-002-2). Anomaly cells per head ∝ calibrated head mix (AM-002-6).

## Parameters
| Parameter | Value (R / N where applicable) |
|---|---|
| period | 2022-01-01 … 2024-12-31 |
| repeat base rate | 0.2 |
| careers | round(0.26 × N) = 26000 |
| p(young 18–30) | 0.85 / 0.35 |
| p(index head PRP) | 0.4 / 0.04 |
| p(co-accused ≥ 1) | 0.75 / 0.35 |
| p(weapon) | 0.45 / 0.12 |
| p(night) | 0.65 / 0.3 |
| p(prior 366–1095 d) | 0.95 / 0.04 |
| extra FIRs after index (R) | 1 + Poisson(1) |
| anomaly rate / spike | 0.002 / max(8, ⌈5√λ⌉), weeks ≥ 12 |
| hotspots per district / radius / duration / intensity | 3 / 300–800 m / 16–40 wk / Poisson(3)·wk⁻¹ |
| level multiplier on background | 1 |
| head-mix tilt | none |
| seasonal phase shift | 0 days |

## Planted truth
- Repeat offenders (cctns_truth.repeat_offender): 7798
- Hotspots (cctns_truth.hotspot): 78
- Anomalous station-weeks (cctns_truth.anomaly_station_week): 1605
- Co-accused persons: 14452; planted FIRs: 69468; background FIRs: 30532; prior FIRs before the period: 5627
- FIRs: 100000; persons: 258222

## Calibration report
Head mix: **PASS** (rule: leaves with reference share ≥ 1 % within ±10 % relative; smaller leaves within ±0.1 percentage point).

| Leaf | Reference | Generated | Deviation | Status |
|---|---|---|---|---|
| BOD_MUR | 0.69 % | 0.67 % | 0.018 pp | PASS |
| BOD_ATM | 1.21 % | 1.22 % | 1.32 % rel | PASS |
| BOD_HRT | 21.06 % | 21.13 % | 0.32 % rel | PASS |
| BOD_KID | 0.67 % | 0.69 % | 0.013 pp | PASS |
| PRP_THF | 6.13 % | 6.16 % | 0.37 % rel | PASS |
| PRP_BUR | 3.05 % | 3.03 % | 0.80 % rel | PASS |
| PRP_ROB | 0.22 % | 0.23 % | 0.011 pp | PASS |
| PRP_DAC | 0.04 % | 0.03 % | 0.002 pp | PASS |
| PRP_VTH | 4.07 % | 4.03 % | 1.10 % rel | PASS |
| CAW_CRU | 8.93 % | 8.88 % | 0.57 % rel | PASS |
| CAW_ASL | 4.39 % | 4.39 % | 0.14 % rel | PASS |
| CAW_RAP | 0.46 % | 0.48 % | 0.013 pp | PASS |
| CAW_POC | 1.60 % | 1.57 % | 1.70 % rel | PASS |
| ECO_CHT | 4.55 % | 4.58 % | 0.60 % rel | PASS |
| ECO_FRG | 0.20 % | 0.21 % | 0.008 pp | PASS |
| ECO_CYB | 0.31 % | 0.31 % | 0.001 pp | PASS |
| RTA_DTH | 5.69 % | 5.66 % | 0.49 % rel | PASS |
| RTA_INJ | 23.81 % | 23.79 % | 0.06 % rel | PASS |
| OTH_NDP | 1.04 % | 1.07 % | 3.01 % rel | PASS |
| OTH_ARM | 0.04 % | 0.03 % | 0.007 pp | PASS |
| OTH_EXC | 10.86 % | 10.89 % | 0.23 % rel | PASS |
| OTH_MIS | 0.97 % | 0.96 % | 0.015 pp | PASS |

Monthly seasonality: **NOT_CALIBRATED**.

| Month | Reference | Generated | Ratio | Status |
|---|---|---|---|---|
| 1 | 8.06 % | 7.37 % | 0.915 | NOT_CALIBRATED |
| 2 | 7.13 % | 6.94 % | 0.973 | NOT_CALIBRATED |
| 3 | 8.48 % | 7.89 % | 0.930 | NOT_CALIBRATED |
| 4 | 8.54 % | 8.35 % | 0.978 | NOT_CALIBRATED |
| 5 | 9.16 % | 8.45 % | 0.923 | NOT_CALIBRATED |
| 6 | 8.70 % | 8.31 % | 0.955 | NOT_CALIBRATED |
| 7 | 8.74 % | 8.52 % | 0.976 | NOT_CALIBRATED |
| 8 | 8.65 % | 8.55 % | 0.988 | NOT_CALIBRATED |
| 9 | 8.13 % | 8.59 % | 1.057 | NOT_CALIBRATED |
| 10 | 8.48 % | 8.97 % | 1.057 | NOT_CALIBRATED |
| 11 | 7.88 % | 8.78 % | 1.114 | NOT_CALIBRATED |
| 12 | 8.06 % | 9.29 % | 1.153 | NOT_CALIBRATED |

## Known unrealism
- Range grouping of districts is synthetic.
- Station names ("<district> PS <nn>") and positions are synthetic; stations may fall outside true district polygons and coastal half-disks are approximate.
- Seasonality is uniform within a district (no district-specific calendar).
- The planted repeat-offender signal is deliberately strong.
- Co-accused are always new persons.
- No person ever changes (no updates to t_person).
- Holdout prior FIRs are dated inside the train period (their registration serials start at 90001).
- Every accused FIR comes from a planted career; background, hotspot and anomaly FIRs have no accused.
