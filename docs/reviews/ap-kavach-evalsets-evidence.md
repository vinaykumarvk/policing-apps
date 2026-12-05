# AP KAVACH evaluation material — evidence (P13 / P14 / P17 inputs)

Branch `ap-kavach-evalsets` (from `feat/ap-kavach-p01` @ cdbc5da), authored 2026-12-05 by an independent
test-material agent. Spec readings and findings: `docs/reviews/evalsets-author-notes.md` (N-1 … N-14).

## 0. Independence statement

- The author did **not** read `apps/kavach-api/prompts/**`, the few-shot files, the NL-to-SQL or hybrid-router
  prompt-building code. Files read: schemas/migrations, the simulator and its data dictionary, the LLDs, the
  acceptance cases, the eval loader / runner / row-compare / MIXED / IMAGES10 code, and the existing eval set files
  (to avoid paraphrasing them).
- The author did **not** run `scripts/eval.ts`, `runNlQuery`, the query routes or any LLM on any SEALED or MIXED
  question, and tuned nothing against the system. Every `expected_result` comes only from SQL written by the author
  and executed directly against the seeded simulator database. The only model used was the Gemini **image** model to
  draw synthetic test images (prompts in §4), never on questions.
- The sealed questions are not reproduced in this file; they live only in `apps/kavach-api/eval/sets/sealed.v1.json`.

## 1. Database used for every expected result (D-SIM-1K)

Throwaway container `evalsets-author-sim` (image `kavach-db:dev`, 127.0.0.1:56391, random per-run passwords, removed
with `docker rm -f -v` after use):

```bash
docker run -d --name evalsets-author-sim -e POSTGRES_PASSWORD=<random> -p 127.0.0.1:56391:5432 kavach-db:dev
psql … -c 'create database cctns_sim'
psql … -d cctns_sim -v db=cctns_sim -v migrator_pw=… -v app_pw=… -v query_pw=… -v eval_pw=… -f apps/cctns-simulator/scripts/bootstrap-roles.sql
CCTNS_SIM_MIGRATOR_DATABASE_URL=… npx tsx apps/cctns-simulator/scripts/migrate.ts          # 001–005 + grants
CCTNS_SIM_MIGRATOR_DATABASE_URL=… npm --workspace apps/cctns-simulator run generate -- --seed 42 --firs 1000 --profile train
#  → {"run_id":"5b3f7207-a684-55af-82b9-6eee32e01efd","profile":"train","seed":42,"firs":1000,"persons":2637,…,"loaded":true}
```

(The exact generator command of LLD FR-004 §13.1. Data span: FIR registrations 2019-04-02 … 2024-12-31; 1 000 FIRs.)

Expected results were then computed by the repo's own code path:

```bash
CCTNS_QUERY_DATABASE_URL=postgres://kavach_api:…@127.0.0.1:56391/cctns_sim \
  npx tsx apps/kavach-api/scripts/load-eval-sets.ts --set SEALED --compute-expected
```

i.e. `computeExpected()` → `withBoundScope(queryPool, ["ap"], 30000)` as the non-superuser `kavach_api` login under
`kavach_query` RLS. Every SEALED query was additionally run as the superuser; results were identical (N-4). MIXED rows:
the same `computeExpected()` through an uncommitted wrapper that restores `documents` (N-2). Keys then reordered to
jsonb order (N-1); values untouched.

## 2. SEALED set — `apps/kavach-api/eval/sets/sealed.v1.json`

- 50 items (`S-001` … `S-050`), `expects_docs: false`, `scope_paths: ["ap"]`.
- **Telugu: 18** (≥ 15). **Paraphrase pairs: 12** (≥ 10) — P01 (S-001/S-002), P02 (S-003/S-004), P03 (S-008/S-009),
  P04 (S-012/S-013), P05 (S-017/S-018), P06 (S-021/S-022), P07 (S-029/S-030), P08 (S-034/S-035), P09 (S-037/S-038),
  P10 (S-042/S-043), P11 (S-046/S-047), P12 (S-010/S-032); members of a pair share `expected_sql` and result.
- **Categories:** COUNT 17, LIST 11, TREND 12, JOIN 10 (several COUNT items also join 2–4 tables).
- Design rules: explicit calendar dates only (no relative time); Telugu items return numbers or codes, never names
  (so a Telugu-language answer cannot be marked wrong for choosing Telugu names); no ties at a LIMIT/threshold
  boundary; month/quarter/year as integers; order-sensitivity only where the question asks for "the highest" (S-044).
- Provenance: for every item the SQL that produced `expected_result` is the item's `expected_sql`, verbatim.

| id | lang | category | pair | expected columns | rows | ordered | expected rows (truncated) |
|---|---|---|---|---|---|---|---|
| S-001 | en | COUNT | P01 | firs | 1 | no | `[["202"]]` |
| S-002 | te | COUNT | P01 | firs | 1 | no | `[["202"]]` |
| S-003 | en | COUNT | P02 | firs | 1 | no | `[["164"]]` |
| S-004 | te | COUNT | P02 | firs | 1 | no | `[["164"]]` |
| S-005 | en | COUNT | — | firs | 1 | no | `[["4"]]` |
| S-006 | te | COUNT | — | firs | 1 | no | `[["18"]]` |
| S-007 | en | JOIN | — | victims | 1 | no | `[["86"]]` |
| S-008 | en | COUNT | P03 | litres | 1 | no | `[["11289.190"]]` |
| S-009 | te | COUNT | P03 | litres | 1 | no | `[["11289.190"]]` |
| S-010 | en | COUNT | P12 | firs | 1 | no | `[["17"]]` |
| S-011 | en | JOIN | — | accused | 1 | no | `[["49"]]` |
| S-012 | en | COUNT | P04 | disposals | 1 | no | `[["16"]]` |
| S-013 | en | COUNT | P04 | disposals | 1 | no | `[["16"]]` |
| S-014 | en | COUNT | — | firs | 1 | no | `[["27"]]` |
| S-015 | te | JOIN | — | firs | 1 | no | `[["14"]]` |
| S-016 | en | COUNT | — | value_inr | 1 | no | `[["811100.00"]]` |
| S-017 | en | COUNT | P05 | charge_sheets | 1 | no | `[["97"]]` |
| S-018 | te | COUNT | P05 | charge_sheets | 1 | no | `[["97"]]` |
| S-019 | te | COUNT | — | persons | 1 | no | `[["73"]]` |
| S-020 | te | JOIN | — | firs | 1 | no | `[["4"]]` |
| S-021 | en | LIST | P06 | fir_reg_num | 3 | no | `[["28090025/2024/00001"], ["28030032/2024/00002"], ["28110031/2024/…` |
| S-022 | te | LIST | P06 | fir_reg_num | 3 | no | `[["28090025/2024/00001"], ["28030032/2024/00002"], ["28110031/2024/…` |
| S-023 | en | LIST | — | ps_name_en | 1 | no | `[["Krishna PS 25"]]` |
| S-024 | en | LIST | — | crime_head_en | 3 | no | `[["Crimes against women and children"], ["Offences affecting the hu…` |
| S-025 | en | LIST | — | dist_name_en | 9 | no | `[["Anantapuramu"], ["Bapatla"], ["Guntur"], ["Kurnool"], ["Nandyal"…` |
| S-026 | en | LIST | — | act_name | 2 | no | `[["Andhra Pradesh Excise Act, 1968"], ["Bharatiya Nyaya Sanhita, 20…` |
| S-027 | en | LIST | — | fir_reg_num | 5 | no | `[["28040013/2024/00001"], ["28130031/2023/00001"], ["28140016/2023/…` |
| S-028 | en | LIST | — | dist_name_en | 3 | no | `[["Krishna"], ["Parvathipuram Manyam"], ["Annamayya"]]` |
| S-029 | en | LIST | P07 | ps_cd, firs | 4 | no | `[["28240004", "10"], ["28100006", "11"], ["28030034", "10"], ["2819…` |
| S-030 | te | LIST | P07 | ps_cd, firs | 4 | no | `[["28240004", "10"], ["28100006", "11"], ["28030034", "10"], ["2819…` |
| S-031 | en | LIST | — | fir_reg_num, court_name | 5 | no | `[["28150017/2020/00001", "Judicial Magistrate of First Class, Palna…` |
| S-032 | te | COUNT | P12 | firs | 1 | no | `[["17"]]` |
| S-033 | en | TREND | — | yr, charge_sheets | 6 | no | `[[2019, "2"], [2020, "7"], [2021, "20"], [2022, "55"], [2023, "97"]…` |
| S-034 | en | TREND | P08 | month_no, firs | 12 | no | `[[1, "6"], [2, "3"], [3, "11"], [4, "15"], [5, "4"], [6, "4"], [7, …` |
| S-035 | te | TREND | P08 | month_no, firs | 12 | no | `[[1, "6"], [2, "3"], [3, "11"], [4, "15"], [5, "4"], [6, "4"], [7, …` |
| S-036 | en | TREND | — | quarter_no, firs | 4 | no | `[[1, "4"], [2, "13"], [3, "5"], [4, "14"]]` |
| S-037 | en | TREND | P09 | yr, arrests | 3 | no | `[[2022, "106"], [2023, "118"], [2024, "148"]]` |
| S-038 | te | TREND | P09 | yr, arrests | 3 | no | `[[2022, "106"], [2023, "118"], [2024, "148"]]` |
| S-039 | te | TREND | — | yr, firs | 3 | no | `[[2022, "32"], [2023, "50"], [2024, "63"]]` |
| S-040 | en | TREND | — | yr, firs | 3 | no | `[[2022, "77"], [2024, "82"], [2023, "79"]]` |
| S-041 | te | TREND | — | yr, value_inr | 3 | no | `[[2022, "580700.00"], [2023, "1332600.00"], [2024, "593700.00"]]` |
| S-042 | en | TREND | P10 | difference | 1 | no | `[["102"]]` |
| S-043 | te | TREND | P10 | difference | 1 | no | `[["102"]]` |
| S-044 | en | TREND | — | month_no | 1 | yes | `[[11]]` |
| S-045 | en | JOIN | — | crime_head_en, accused | 6 | no | `[["Crimes against women and children", "107"], ["Economic and cyber…` |
| S-046 | en | JOIN | P11 | avg_age | 1 | no | `[["38.78"]]` |
| S-047 | te | JOIN | P11 | avg_age | 1 | no | `[["38.78"]]` |
| S-048 | en | JOIN | — | firs | 1 | no | `[["95"]]` |
| S-049 | te | JOIN | — | persons | 1 | no | `[["11"]]` |
| S-050 | en | JOIN | — | gender_cd, firs | 2 | no | `[["F", "155"], ["M", "190"]]` |

Hashes: `sealed.v1.json` file sha256 `c5abb82debb835278463803379bf93338f071ef5172bfe689afa38dcc97b1833`;
`llm-sealed` v1 registered by `register-eval-sets.ts` (FR-013 §4.3 canonical rows) sha256
`6385a78304847da6c96e65db1b8dbc738b2197ceadd7f9bae3efe831ea40fc81` (see N-3: these are different by construction).

## 3. MIXED set — `apps/kavach-api/eval/sets/mixed.v1.json`

10 items (`M-01` … `M-10`), **4 Telugu** (M-04, M-08, M-09, M-10), `expects_docs: true`, `scope_paths: ["ap"]`,
`expected_result.documents` = sha256 of the corpus PDF(s) that answer the document half (LLD FR-005 §9.1; N-9).
File sha256 `85f94315d3992f49a8598b06e444fa0c022526ed79cfee692f7ce813541a1254`; `llm-mixed` v1 sha256
`78bb904b5bec5560337b4dee0f38972636c57b75b6e4260f49b4faef604486f4`.

| id | expected_sql (author-written; result computed as §1) |
|---|---|
| M-01 | `SELECT sum(s.quantity) AS kg FROM cctns.t_property_seizure s WHERE s.property_type_cd = 'DRUG' AND s.unit_cd = 'KG'` |
| M-02 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id WHERE cd.crime_head_cd = 'CAW_POC' AND f.fir_reg_dt >= TIMESTAMP '2023-01-01' AND f.fir_reg_dt < TIMESTAMP '2024-01-01'` |
| M-03 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id WHERE cd.crime_head_cd = 'ECO_CYB'` |
| M-04 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id WHERE cd.crime_head_cd = 'RTA_DTH' AND f.fir_reg_dt >= TIMESTAMP '2023-01-01' AND f.fir_reg_dt < TIMESTAMP '2024-01-01'` |
| M-05 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.m_police_station ps ON ps.ps_cd = f.ps_cd WHERE ps.dist_cd = '2814' AND f.fir_reg_dt >= TIMESTAMP '2024-01-01' AND f.fir_reg_dt < TIMESTAMP '2025-01-01'` |
| M-06 | `SELECT count(*) AS arrests FROM cctns.t_arrest a WHERE a.arrest_type_cd = 'ARR' AND a.arrest_dt >= TIMESTAMP '2023-01-01' AND a.arrest_dt < TIMESTAMP '2024-01-01'` |
| M-07 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f WHERE f.fir_status_cd = 'CS'` |
| M-08 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id WHERE cd.crime_head_cd = 'CAW_CRU' AND f.fir_reg_dt >= TIMESTAMP '2024-01-01' AND f.fir_reg_dt < TIMESTAMP '2025-01-01'` |
| M-09 | `SELECT count(DISTINCT fp.person_id) AS victims FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id JOIN cctns.t_fir_person fp ON fp.fir_id = f.fir_id JOIN cctns.t_person p ON p.person_id = fp.person_id WHERE cd.crime_head_cd = 'CAW_CRU' AND fp.role_cd = 'VIC' AND p.gender_cd = 'F' AND f.fir_reg_dt >= TIMESTAMP '2023-01-01' AND f.fir_reg_dt < TIMESTAMP '2024-01-01'` |
| M-10 | `SELECT count(*) AS firs FROM cctns.t_fir_registration f JOIN cctns.t_crime_details cd ON cd.fir_id = f.fir_id WHERE cd.crime_head_cd = 'OTH_NDP' AND f.fir_reg_dt >= TIMESTAMP '2024-01-01' AND f.fir_reg_dt < TIMESTAMP '2025-01-01'` |

| id | lang | columns | expected rows | documents (sha256 prefix) | document fact the answer needs (where, checked by the author in the extracted text) |
|---|---|---|---|---|---|
| M-01 | en | kg | 320.762 | 236331557c65 (NDPS Gazette + commentary) | s.50(1): may require to be taken to the nearest Gazetted Officer or Magistrate |
| M-02 | en | firs | 4 | e49f17489974 (wp POCSO) | "Mandatory reporting": failure to report → imprisonment up to six months and/or fine |
| M-03 | en | firs | 3 | fae168dd7d4f (wp IT Act) | 66D: imprisonment up to three years and/or fine up to ₹1,00,000 |
| M-04 | te | firs | 24 | 3b51bdf2187a (wp Motor Vehicles Act) | claims decided in the Motor Accident Claims Tribunal |
| M-05 | en | firs | 8 | 7d10cbb7628e (wp FIR), 5c6a7a4c7180 (BNSS + commentary) | s.173: information may be given irrespective of the area where the offence was committed (Zero FIR) |
| M-06 | en | arrests | 118 | 5c6a7a4c7180 (BNSS + commentary) | s.58: not more than 24 hours, excluding journey time to the Magistrate |
| M-07 | en | firs | 249 | 5c6a7a4c7180 (BNSS + commentary) | s.193(2): within two months from the date the information was recorded |
| M-08 | te | firs | 32 | e27f097f962f (te గృహ హింస), 35374c864a3c (wp Dowry) | Protection of Women from Domestic Violence Act passed in 2005 |
| M-09 | te | victims | 28 | 35374c864a3c (wp Dowry) | Section 498A upheld by the Supreme Court in 2005 |
| M-10 | te | firs | 1 | 5b1e5f80bf45 (wp NDPS) | commercial quantity: RI 10–20 years and fine ₹1–2 lakh |

## 4. Document corpus D-DOCS — `docs/tests/fixtures/kavach-docs/` (11 PDFs, 5.4 MB)

`manifest.json` = `[{file, title, docType, language, sourceUrl, licence}]` (ingest-corpus.ts / LLD FR-005 §6.4).
All downloads were made into a separate scratch directory, never executed; HTML was sanitised (scripts, styles,
links, images, event attributes removed) and printed to PDF with Playwright Chromium with **JavaScript disabled and
network blocked**. Rebuild: `docs/tests/fixtures/kavach-docs/build/build-wiki.sh <out>` (pinned revisions; a rebuilt
PDF has the same text but different bytes/sha256 because PDF timestamps differ — the committed PDFs are the frozen
ones).

| file | sha256 | type / lang | source (retrieved 2026-12-05) | licence |
|---|---|---|---|---|
| bnss-2023-gazette.pdf | 5c6a7a4c7180509b203b14e96e5b8f2272631e866b18f99baf58495248f65896 (2,065,134 bytes, 254 pp = 5 pp commentary + 249 pp Gazette) | ACT / en | Gazette of India Extraordinary No. 54 (CG-DL-E-25122023-250884), PRS mirror https://prsindia.org/files/bills_acts/bills_parliament/2023/The%20Bharatiya%20Nagarik%20Suraksha%20Sanhita,%202023.pdf (India Code returned HTTP 504); Gazette original sha256 5e60e2afe30d0fe7eca4f8126301146b76c86a444e690581f81eb564843517fe | Govt of India Act / Gazette reproduced unchanged together with original commentary; Copyright Act 1957 s.52(1)(q)(ii) — see licence note below |
| ndps-act-1985-gazette.pdf | 236331557c656b4d539631d090f825971f4721efaab738f94833428088562d09 (2,003,710 bytes, 37 pp = 3 pp commentary + 34 pp Gazette) | ACT / en | Gazette of India Extraordinary No. 75, 16-09-1985 (as enacted), https://narcoticsindia.nic.in/legislation/ndpsact.pdf; Gazette original sha256 cda410d22d910bb293c9765e1e3c7e16fbf89e18d4e413953aa54e627b1d9a39 | as above |
| wp-pocso-act-2012.pdf | e49f174899747e94d2493b4d79219aaa5b26fad4ccdee93ec41a24b49453aa55 | OTHER / en | en.wikipedia "Protection of Children from Sexual Offences Act, 2012" oldid 1387741422 | CC BY-SA 4.0 |
| wp-motor-vehicles-act.pdf | 3b51bdf2187a9c4dd4c6f88a046a2b33278f13fdac5fabfd901fa153336363a1 | OTHER / en | en.wikipedia "Motor Vehicles Act" oldid 1388034628 | CC BY-SA 4.0 |
| wp-information-technology-act-2000.pdf | fae168dd7d4ffc9d7a5fe833639411ecd386651374e64409a88f1ccfab5df1f7 | OTHER / en | en.wikipedia "Information Technology Act, 2000" oldid 1388704557 | CC BY-SA 4.0 |
| wp-first-information-report.pdf | 7d10cbb7628ed8a9a37ba71675feea9b9f25ff3f6afe751351a418ca6baf943a | OTHER / en | en.wikipedia "First information report" oldid 1389620232 | CC BY-SA 4.0 |
| wp-dowry-system-in-india.pdf | 35374c864a3c80be34ad17e5741cda0166965fadc86834d897ab98346ab63ae3 | OTHER / en | en.wikipedia "Dowry system in India" oldid 1389627383 | CC BY-SA 4.0 |
| wp-andhra-pradesh-police.pdf | 78eccec1efacda49905dd23c2269a2343699b27630726e8d6334249aae790629 | OTHER / en | en.wikipedia "Andhra Pradesh Police" oldid 1387975454 | CC BY-SA 4.0 |
| wp-ndps-act-1985.pdf | 5b1e5f80bf451db01aa9d2d0a2f5ed16a013913b11bc1678580b333b1771d74b | OTHER / en | en.wikipedia "Narcotic Drugs and Psychotropic Substances Act, 1985" oldid 1383772423 | CC BY-SA 4.0 |
| te-wp-varakatnam.pdf | 0f0b24d5c9027b75c30a35783ecbe6569f70afdc93eb919770cc9623aa006362 | OTHER / te | te.wikipedia "వరకట్నం" oldid 4800253 | CC BY-SA 4.0 |
| te-wp-gruha-himsa.pdf | e27f097f962f6210996881005565767c483162a8d23299ab80e36f077149ffb8 | OTHER / te | te.wikipedia "గృహ హింస" oldid 4107509 | CC BY-SA 4.0 |

Licence note for the two Act PDFs (Copyright Act 1957 s.52(1)(q)(ii)). s.52(1)(q)(i) excludes an Act of a Legislature,
so the basis is s.52(1)(q)(ii): reproduction of an Act "together with any commentary thereon or any other original
matter". Operator decision (2026-12-05): each Act PDF now carries original commentary written by the corpus authors.
Part A (BNSS 5 pp, NDPS 3 pp; every page headed "Commentary (original, for test use)") gives the Act's purpose and
background, its structure (chapter table), notes on the main chapters and explanatory notes on the sections the MIXED
items use — BNSS s.58 (M-06), s.173 (M-05), s.193(2) (M-07), NDPS s.50 (M-01) — plus BNSS ss.35, 47–48, 105, 176, 187,
531 and NDPS ss.2, 42, 51–52, 57; the NDPS commentary also warns that the text is as enacted (later amendments not
included) and that its OCR text layer has recognition errors. Part B is the Gazette PDF's pages copied unchanged
(content streams and page boxes byte-identical to the originals; per-page text extracted by
`apps/kavach-api/src/documents/pdf-text.ts` identical to before). Rebuild, byte-reproducible:
`docs/tests/fixtures/kavach-docs/build/build-commentary.sh <out>` (pypdf 5.1.0 + reportlab 4.2.5 in a throwaway venv;
source text in `build/commentary/*.commentary.txt`, script `build/add_commentary.py`). Whether this satisfies
s.52(1)(q)(ii) remains a legal judgement for the operator (item 3 in §7).

Leak fix (2026-12-06): the first commentary build had a closing section "5. Using this document in the test corpus"
that named the MIXED set and the questions relying on each Act, and an opening line crediting "the authors of the
AP KAVACH evaluation corpus". Because the commentary is part of the searched corpus, that leaked test information.
Both were removed (opening line now "written for this test corpus"; no other commentary text changed) and the two
PDFs rebuilt; two consecutive builds are byte-identical. Provenance of the superseded files: BNSS
78e1e91ed5d9054a0d29e76ec239ebfd0fa56dc96d63fbb020d984eb49d759e2 (2,065,557 bytes) → 5c6a7a4c7180…;
NDPS 3c67a4a784c0f3f052b848e16381fac28312a51e3f0038efefcb2ed2735bd723 (2,004,832 bytes, 4 pp commentary) →
236331557c65… (3 pp commentary). Only the document hashes in `mixed.v1.json` `expected_result.documents` changed.

CC BY-SA compliance: page 1 of every Wikipedia PDF carries title, revision, source URL, licence + link, author
attribution ("Wikipedia contributors", see page history) and a change note (rendering; images, infoboxes, navboxes,
reference markers and the reference list removed); the PDF is distributed under the same licence.

## 5. Images D-IMG — `docs/tests/fixtures/images/`

`manifest.json` = exactly 10 entries `[{file, question, language}]` (LLD FR-006 §8; 6 en / 4 te; 6 JPEG, 2 PNG,
2 WebP). `ground-truth.json` = author's description of each image (categories, plates, text, facts) for the human
reviewer. Not in the manifest (N-10): `edge-oversize-10.1mib.jpg` (10,590,618 B, sha256 93a6f1c0…f5b → `TOO_LARGE`),
`edge-unsupported.gif` (sha256 9d69f58e…16c → `UNSUPPORTED_TYPE`). All synthetic; no real person, plate (RTO code
`00` is not allotted), document or brand-identified place; metadata stripped. Licence: synthetic, made by the author
for this corpus; no third-party material. Rebuild sources in `docs/tests/fixtures/images/build/`.

| file | sha256 | categories covered | how made |
|---|---|---|---|
| img01-street-car-plate.jpg | 5d94cb8bd726efeef1fbd30831c46fd2b9250f77496da8a5c6990b9e6a89ce5e | VEHICLE, plate AP 00 KV 4821 (street-scene JPEG with readable plate) | gemini-2.5-flash-image, prompt P1 |
| img02-motorcycle-rear-plate.webp | 34c03e9b4e7b1bb66598d317e939b415b567848831fa16dcb2a46f7e996e861a | VEHICLE, plate AP 00 TS 7310 (WebP) | Gemini, P2 |
| img03-bus-stop-people.jpg | f08aa54c5adde15ba096daeb7457b1ec8946e56264147605e2c95efa67eb6dcd | PERSON ×3 (fictional faces) | Gemini, P3 |
| img04-weapon-exhibits.jpg | 37962a72154baca16e86e744d2abb4678944a7053cb3dad09d5ed29d9ca8b5f9 | WEAPON (replica pistol, machete), tag text | Gemini, P4 |
| img05-seized-packets.png | 6b0a1cbb2b71d04aea51987c36638876825cce4102ef05a059abb6872f9f8ce5 | DRUG_PACKET-like packets ×4 (PNG) | Gemini, P5 |
| img06-seizure-memo-document.jpg | 9f1bcfe4297739f40ab5c4a1a11d423f145c35099442417790214e275262857f | document photo (en + te text) | rendered: build/img06-document.html |
| img07-sms-screenshot.png | 271435bdbe63d2c0d6fb673a2e2952f0b07612f6ef31b91c9b7806c5577012c6 | screenshot (phishing SMS) | rendered: build/img07-screenshot.html |
| img08-police-station-signboard.webp | 761abcfb7cc7ba92e66f00724e1dedb54bbe1f59cd3bcdb0f6de370f4a02981f | signboard text te + en | rendered: build/img08-signboard.html |
| img09-road-accident-scene.jpg | c00771d6265117ef56b2195f762863f1935cd1642df8e3853048b7ae19927f53 | VEHICLE ×2, unreadable plate | Gemini, P9 |
| img10-liquor-seizure.jpg | 74833e8e3978a73660cdba7aaf0c8d18a1f92b23aca0da2700f5671911a2fb40 | seized containers (3 cans, 8 bottles) | Gemini, P10 |

Gemini prompts (synthetic content only; key taken from the environment per command, never printed or stored):
- P1 — daytime street scene, small Andhra Pradesh town, white hatchback parked, front plate large and sharp reading exactly "AP 00 KV 4821", unbranded awnings, no people close, no logos.
- P2 — black motorcycle from directly behind on a quiet coastal residential lane, two-line rear plate "AP 00" / "TS 7310", nobody in frame, no logos.
- P3 — town bus stop, exactly three fictional adults (man in blue shirt with phone; woman in green saree seated; older man in white shirt with closed black umbrella), yellow auto-rickshaw without visible plate, no text.
- P4 — evidence photo on grey table: black replica pistol with orange muzzle tip, steel machete with wooden handle, tag "EXHIBIT 2 - TEST", metric ruler, no people.
- P5 — overhead seizure photo: four brown-tape-wrapped packets in a row, card "SEIZURE TEST 05", no other objects.
- P9 — minor road accident: red scooter on its side beside a silver sedan with dented bumper, plates out of view, two orange cones, no people, no text.
- P10 — police store room: three blue jerry cans and twelve unlabelled clear bottles (the model drew 8; ground truth records 8), no people, no text.
Post-processing: `build/finalize_images.py` (resize ≤ 1300 px, re-encode, metadata stripped, edge files).
Author's own visual check of all 10 is recorded in `ground-truth.json`; it is **not** a human review.

## 6. Validators run (no LLM, no NL pipeline)

| check | result |
|---|---|
| `load-eval-sets.ts --set SEALED --compute-expected` (D-SIM-1K, kavach_api under RLS, scope ap) | computed 50 |
| same `computeExpected()` for MIXED (+ documents restored) | computed 10 |
| runner's own `loadSet()` (`scripts/eval.ts`: SEALED = 50 and ≥ 15 te; MIXED `validateMixedSet`) | SEALED 50, MIXED 10, SCOPE_ESCAPE 36 valid |
| `load-eval-sets.ts --set SEALED` and `--set MIXED` into a migrated kavach DB (all 16 kavach migrations), twice | "loaded and verified" (after N-1 key order) |
| `register-eval-sets.ts` | llm-sealed v1 (50), llm-mixed v1 (10) created, sha256 above |
| corpus: manifest rules of ingest-corpus.ts + repo `extractPdfText()` on each PDF | 11/11 OK, text extractable (Telugu defect N-7) |
| images: `loadImages10Manifest` + `readEntryImage` (upload-route `checkImage`) | 10/10 accepted; edge files rejected TOO_LARGE / UNSUPPORTED_TYPE |
| sealed vs existing sets (rehearsal, alt-schema, scope-escape, mixed): normalised equality | 0 matches (closest similarity 0.81, different filter — N-13) |
| TC-004-58 (sealed vs prompts/few-shots) | **not run by the author** (prompts unread by rule) — conductor to run |
| ingest with real embeddings, eval runs | not run (out of scope; needs the system and the operator's key) |

The throwaway container was removed (`docker rm -f -v evalsets-author-sim`) after these checks.

## 7. Open human / operator items

1. **Native Telugu review** of the 18 SEALED and 4 MIXED Telugu questions and the 4 Telugu image questions
   (terminology follows `apps/kavach-ui/src/locales/te.ts` and the simulator's `crime_head_te` names, but no native
   speaker has reviewed them).
2. **Human image reviewer** for IMAGES10 (THR-FR006-REVIEW). An independent-agent check may be done later but is not a
   human review; `ground-truth.json` is the author's description only.
3. **Licence confirmation** for the two Gazette Act PDFs under s.52(1)(q)(ii) — now reproduced together with original
   commentary (§4 licence note, N-6); Wikipedia items are CC BY-SA 4.0.
4. Operator decision on the loader defects N-1/N-2 and the AT-FR004-17 hash wording N-3.
5. The sealed set must be held out: approve P13 only if the sealed file was never shown to the system's authors or
   prompts (TC-004-58 by the conductor).
