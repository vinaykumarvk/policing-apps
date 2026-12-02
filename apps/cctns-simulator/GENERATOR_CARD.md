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

## Parameters
| Parameter | Value (R / N where applicable) |
|---|---|
| period | 2022-01-01 … 2024-12-31 |
| repeat base rate | 0.2 |
| careers | round(0.35 × N) = 35000 |
| p(young 18–30) | 0.85 / 0.35 |
| p(index head PRP) | 0.75 / 0.3 |
| p(co-accused ≥ 1) | 0.75 / 0.35 |
| p(weapon) | 0.45 / 0.12 |
| p(night) | 0.65 / 0.3 |
| p(prior 366–1095 d) | 0.75 / 0.04 |
| extra FIRs after index (R) | 1 + Poisson(0.6) |
| anomaly rate / spike | 0.002 / max(8, ⌈5√λ⌉), weeks ≥ 12 |
| hotspots per district / radius / duration / intensity | 3 / 300–800 m / 16–40 wk / Poisson(3)·wk⁻¹ |
| level multiplier on background | 1 |
| head-mix tilt | none |
| seasonal phase shift | 0 days |

## Planted truth
- Repeat offenders (cctns_truth.repeat_offender): 7055
- Hotspots (cctns_truth.hotspot): 78
- Anomalous station-weeks (cctns_truth.anomaly_station_week): 1590
- Co-accused persons: 19780; planted FIRs: 72204; background FIRs: 27796; prior FIRs before the period: 4428
- FIRs: 100000; persons: 272680

## Calibration report
Head mix: **FAIL** (rule: leaves with reference share ≥ 1 % within ±10 % relative; smaller leaves within ±0.1 percentage point).

| Leaf | Reference | Generated | Deviation | Status |
|---|---|---|---|---|
| BOD_MUR | 0.69 % | 0.63 % | 0.063 pp | PASS |
| BOD_ATM | 1.21 % | 1.10 % | 8.87 % rel | PASS |
| BOD_HRT | 21.06 % | 19.56 % | 7.10 % rel | PASS |
| BOD_KID | 0.67 % | 0.64 % | 0.035 pp | PASS |
| PRP_THF | 6.13 % | 9.09 % | 48.24 % rel | FAIL |
| PRP_BUR | 3.05 % | 4.54 % | 48.89 % rel | FAIL |
| PRP_ROB | 0.22 % | 0.35 % | 0.132 pp | FAIL |
| PRP_DAC | 0.04 % | 0.05 % | 0.017 pp | PASS |
| PRP_VTH | 4.07 % | 6.14 % | 50.70 % rel | FAIL |
| CAW_CRU | 8.93 % | 8.43 % | 5.67 % rel | PASS |
| CAW_ASL | 4.39 % | 4.16 % | 5.30 % rel | PASS |
| CAW_RAP | 0.46 % | 0.46 % | 0.004 pp | PASS |
| CAW_POC | 1.60 % | 1.47 % | 8.09 % rel | PASS |
| ECO_CHT | 4.55 % | 4.42 % | 2.87 % rel | PASS |
| ECO_FRG | 0.20 % | 0.19 % | 0.004 pp | PASS |
| ECO_CYB | 0.31 % | 0.29 % | 0.019 pp | PASS |
| RTA_DTH | 5.69 % | 5.13 % | 9.82 % rel | PASS |
| RTA_INJ | 23.81 % | 21.44 % | 9.95 % rel | PASS |
| OTH_NDP | 1.04 % | 0.99 % | 4.60 % rel | PASS |
| OTH_ARM | 0.04 % | 0.02 % | 0.011 pp | PASS |
| OTH_EXC | 10.86 % | 9.99 % | 8.04 % rel | PASS |
| OTH_MIS | 0.97 % | 0.89 % | 0.080 pp | PASS |

Monthly seasonality: **NOT_CALIBRATED**.

| Month | Reference | Generated | Ratio | Status |
|---|---|---|---|---|
| 1 | 8.06 % | 7.67 % | 0.951 | NOT_CALIBRATED |
| 2 | 7.13 % | 7.06 % | 0.990 | NOT_CALIBRATED |
| 3 | 8.48 % | 8.19 % | 0.965 | NOT_CALIBRATED |
| 4 | 8.54 % | 8.00 % | 0.937 | NOT_CALIBRATED |
| 5 | 9.16 % | 8.61 % | 0.940 | NOT_CALIBRATED |
| 6 | 8.70 % | 8.45 % | 0.972 | NOT_CALIBRATED |
| 7 | 8.74 % | 8.62 % | 0.987 | NOT_CALIBRATED |
| 8 | 8.65 % | 8.60 % | 0.994 | NOT_CALIBRATED |
| 9 | 8.13 % | 8.58 % | 1.055 | NOT_CALIBRATED |
| 10 | 8.48 % | 9.03 % | 1.065 | NOT_CALIBRATED |
| 11 | 7.88 % | 8.43 % | 1.069 | NOT_CALIBRATED |
| 12 | 8.06 % | 8.77 % | 1.088 | NOT_CALIBRATED |

## Known unrealism
- Range grouping of districts is synthetic.
- Station names ("<district> PS <nn>") and positions are synthetic; stations may fall outside true district polygons and coastal half-disks are approximate.
- Seasonality is uniform within a district (no district-specific calendar).
- The planted repeat-offender signal is deliberately strong.
- Co-accused are always new persons.
- No person ever changes (no updates to t_person).
- Holdout prior FIRs are dated inside the train period (their registration serials start at 90001).
- Every accused FIR comes from a planted career; background, hotspot and anomaly FIRs have no accused.
