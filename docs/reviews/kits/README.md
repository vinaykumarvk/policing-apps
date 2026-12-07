# AP KAVACH — release kits for human and demo-VM items

These kits cover the release items that only a person, or the demo VM, can close. Each one is self-contained: give it
to the person in the "owner" column. Each kit states its purpose, who should do it, the time, the inputs, the steps, a
results form, the pass criteria, how the result closes the item, and what to send back.

Sources: `docs/spec/ap-kavach/manifest.json` (`release_blockers`, `pre_production_blockers`),
`docs/reviews/ap-kavach-done-report-2026-12-05.md` §8, `deploy/kavach-demo/RELEASE-CHECKLIST.md`,
`docs/spec/ap-kavach/pipeline/checks/p14.sh` (P14-X3) and `p19.sh` (P19-X3/X4/X5). State as of 2026-12-06, branch
`feat/ap-kavach-p01`.

## Index

| Kit | Owner role | Blocker / item | Effort | Output that closes it |
|---|---|---|---|---|
| [1. Image analysis human review](kit-1-image-review.md) | Image reviewer (reads English and Telugu) + operator for the export | RB-P14 (IMAGES10 human re-review); check **P14-X3** | Operator 30–45 min; reviewer 2–3 h | `docs/reviews/kavach-image-review-<YYYY-MM-DD>.md`: the latest by name, human footer `Reviewer: <name>  Date: <date>  Total factual errors: 0`, no NON-HUMAN banner |
| [2. Legal check of the Act-PDF commentary](kit-2-act-commentary-legal-review.md) | Legal reviewer (criminal procedure / NDPS; Copyright Act for the s.52 opinion) | RB-P14 (s.52(1)(q)(ii) legal call); done report §8 item 3 | 4–6 h | `docs/reviews/kavach-act-commentary-legal-review-<YYYY-MM-DD>.md` (human gate; no machine check) |
| [3. Telugu native-speaker review](kit-3-telugu-native-review.md) | Native Telugu reviewer with official / police Telugu; a field officer as second reviewer | Operator input "Telugu native review"; done report §8 items 3 and 7; RELEASE-CHECKLIST B6; FR-016 O-1; `p19.sh` human note | Demo scope 2–3 days; all apps 5–7 days | `docs/reviews/kavach-telugu-review-<YYYY-MM-DD>.md` + filled CSVs `docs/reviews/kavach-telugu-review-<YYYY-MM-DD>-<app>.csv` (human gate) |
| [4. Survey of India / map compliance](kit-4-survey-of-india-map-compliance.md) | GIS / map compliance certifier | RB-P16 (Survey of India part); AMB-28; AT-FR011-15; FR-011 O-1 | ½ day | `docs/reviews/kavach-soi-map-review-<YYYY-MM-DD>.md` + screenshots (human gate) |
| [5. Demo VM](kit-5-demo-vm.md) | VM operator (Linux / LUKS / TLS admin); rehearsal operator; presentation reviewers | **P19-X3, P19-X4, P19-X5**; done report §8 item 4; RELEASE-CHECKLIST §G | 2 working days, both dry runs within 48 h | `docs/reviews/kavach-rehearsal-<YYYY-MM-DD>.md` (≥ 2 REHEARSAL + ≥ 1 ALT_SCHEMA run sections) + ≥ 2 `docs/reviews/kavach-rehearsal-<runId>-presentation.csv`; green X4/X5 in a `p19.sh` run on the VM; `docs/reviews/kavach-disk-encryption-<YYYY-MM-DD>.md` |
| [6. Operator decisions still open](kit-6-operator-decisions.md) | Operator + security lead (+ privacy officer for PPB-001) | Residuals of PPB-001/002/003/004/005; F-RL-MUTATION, F-RL-SIGNOFF-KEY | 60–90 min meeting | `docs/reviews/kavach-operator-decisions-<YYYY-MM-DD>.md` + manifest notes |

Not covered by a kit (still open, see done report §8): RB-P13/RB-P14 latency (NFR-1); the RB-P16 manual keyboard and
screen-reader pass (AT-FR011-17); Ed25519 signing key, IQW token-switch window, AP emblem, NCRB 2022 share
confirmation, synthetic station-strength acceptance, UD-001; the native Telugu review of the held-back SEALED and
MIXED sets (custody rules; these kits must not touch those sets).

## Helper

- `tools/export-telugu-review.mjs`: exports the English/Telugu UI string pairs of the five apps to spreadsheet-ready
  CSVs for kit 3 (`node docs/reviews/kits/tools/export-telugu-review.mjs`). It only reads files. Output goes to
  `docs/reviews/kits/out/`, which is git-ignored.

## Inconsistencies found while writing the kits

Status as of 2026-12-07: items marked **FIXED** were changed in the repository; the others still need the named human input.

1. **FIXED 2026-12-07** (`eval.ts` resolves `--export` from the directory npm was run in; `test/eval-export.test.ts`). **IMAGES10 export path.** `apps/kavach-api/scripts/eval.ts` (usage text) and the `p14.sh` P14-X3 red message say
   `eval --set IMAGES10 --export docs/reviews/`. Run as `npm --workspace apps/kavach-api run eval -- …`, the script
   runs in `apps/kavach-api`, so that relative path writes `apps/kavach-api/docs/reviews/…`, where P14-X3 does not
   look. Kit 1 uses `--export "$PWD/docs/reviews/"`.
2. **FIXED 2026-12-06/07** (P14-X3 scans every review file and ignores NON-HUMAN ones; the export never overwrites a same-date file, it adds `-2`, `-3`). **P14-X3 cannot tell a human from an agent review.** It reads the alphabetically last
   `docs/reviews/kavach-image-review-*.md` and checks only that a reviewer name is filled and `Total factual errors: 0`.
   The NON-HUMAN agent file `kavach-image-review-2026-12-05.md` already passes the machine part. Also:
   - a suffixed name such as `…-2026-12-05-human.md` sorts **before** the agent file and would be ignored;
   - the export file date is the UTC date, and an export on the same UTC date overwrites the existing file.
3. **FIXED 2026-12-07** (`p19.sh` runs a root-owned copy, `/usr/local/sbin/kavach-check-disk-encryption`, only if it is identical to the repo script; kit 5 §5.6, README §3/§8, RELEASE-CHECKLIST A5/§G). **P19-X5 sudo rule.** `p19.sh` runs `sudo -n bash deploy/kavach-demo/scripts/check-disk-encryption.sh` (relative
   path, via `bash`). RELEASE-CHECKLIST §G step 6 and the P19 evidence say "passwordless sudo for
   `check-disk-encryption.sh` only", and README §8 uses `sudo scripts/check-disk-encryption.sh`. A sudoers rule naming
   the script does not match what `p19.sh` runs; the rule must be `/usr/bin/bash deploy/kavach-demo/scripts/check-disk-encryption.sh`.
   Because that rule names a relative path, it is effectively a root grant: kit 5 makes it temporary.
4. **DOCUMENTED 2026-12-07** (RELEASE-CHECKLIST §G step 6 lists the toolchain). **`p19.sh` on the VM needs the whole developer toolchain.** X4 and X5 need `p19.sh` to run on the VM. The same run
   executes P19-X6: npm, Python `pip-licenses`, Playwright, throwaway Docker test environments, re-runs of P01–P18,
   and the LLM key for P13/P14/P17. README and RELEASE-CHECKLIST describe the VM as a Docker-only host and do not list
   these. Port 8090 (`checks/p03.sh`; `deploy/kavach-demo/docker-compose.test.yml`) can collide; `CCTNS_SIM_PORT`
   overrides it for P03 only.
5. **FIXED 2026-12-06** (PPB and F-1 rows marked closed). **RELEASE-CHECKLIST and README are behind the manifest.** `RELEASE-CHECKLIST.md` §C lists PPB-001, PPB-003, PPB-004
   and PPB-005 as open, and §F lists F-1 (the platform-sso 200-instead-of-429) as open. The manifest closed all of them
   on 2026-12-06 (F-1 as PPB-006). `deploy/kavach-demo/README.md` (lines 4–5) and the `docker-compose.yml` header
   still say "PPB-001 is open".
6. **OPEN — judged at the human gate by design.** **P19-X3 checks shapes, not content.** It counts report sections and presentation CSV files. It does not check that
   the CSVs are scored, that runs are within 48 h, or that ALT_SCHEMA was 10/10: those are judged at the gate. An
   ALT_SCHEMA CSV also counts toward the "≥ 2 presentation CSVs".
7. **FIXED 2026-12-07** (disk evidence is now `docs/reviews/kavach-disk-encryption-<YYYY-MM-DD>.md`; the other reviews use the index names). **Evidence file names no check reads.** RELEASE-CHECKLIST A5 prescribes `docs/reviews/<date>-disk-encryption.md`;
   no check reads it, and it does not follow the `kavach-*` naming of the other review files. The legal, Telugu, map
   and decision reviews have no prescribed file name at all; these kits propose the `kavach-…-<YYYY-MM-DD>.md` names
   used in the index.
8. **PARTLY FIXED 2026-12-07**: the caption now says the depiction is not yet verified (en + te; restore the AC-011-5 wording if kit 4 passes) and DATA_MODEL CAV-006 records the OSM source. The AP-box cut vs zoom 4–8 stays for the kit 4 reviewer. **Survey of India claim vs data.** The map caption (`map.attribution`, en and te) already says "Boundaries as per
   Survey of India", though the check has not been done (`boundaries/README.md` calls it an unverified claim).
   AT-FR011-15 asks for national and state boundaries at zoom 4–8, but the basemap is cut to the AP box
   (`--bbox=76.5,12.5,85.0,19.5`), so India's external boundary is never drawn. `DATA_MODEL.md` (CAV-006) still says
   the district polygons come from Government of India open data; OSM was loaded instead (AM-P16-BOUNDARY).
9. **DOCUMENTED 2026-12-07** (kit 3 §4 sets the custody rules for the held-back review). **Telugu review of "the manufactured sets".** Done report §8 item 3 asks for a native Telugu review of the
   manufactured sets, which include SEALED and MIXED. Kit 3 covers only the development, rehearsal and
   alternate-schema sets. The held-back sets need a separate, custody-controlled review.
10. **OPEN — waits on kit 3 and the RB-P14 inputs.** **Rehearsal sets are still `"status": "draft"`.** `rehearsal run` refuses a draft set (exit 4), so P19-X3 cannot be
    produced until the sets are frozen. Freezing waits on kit 3 (Telugu questions) and the RB-P14 corpus and image
    inputs.
11. **FIXED 2026-12-07** (answers are written in full). **`dev-hybrid.ts --out` truncates answers** to 400 characters. Kit 3 uses rehearsal CSVs or the UI for full
    Telugu answers.
