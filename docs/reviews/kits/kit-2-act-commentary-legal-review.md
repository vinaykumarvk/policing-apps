# Kit 2 — Legal check of the commentary added to the two Act PDFs

## 1. Purpose

KAVACH's test document collection holds two Acts, reproduced from the Gazette of India:
- the Bharatiya Nagarik Suraksha Sanhita, 2023 (BNSS);
- the Narcotic Drugs and Psychotropic Substances Act, 1985 (NDPS Act), as enacted.

Section 52(1)(q)(i) of the Copyright Act, 1957 excludes Acts of a Legislature, so the project relies on section
52(1)(q)(ii): an Act may be reproduced "together with any commentary thereon or any other original matter". On
2026-12-05 the operator decided that the project team would write a short commentary and add it to the front of each
PDF (Part A). The Gazette pages follow unchanged (Part B).

A qualified legal reviewer must confirm four things:
1. **Accuracy:** each statement in the commentary correctly describes the Act and the law it mentions.
2. **Clear marking:** a reader can always tell commentary from Act text.
3. **No change to the Act text:** Part B is the Gazette text, unaltered.
4. **Copyright basis:** in the reviewer's opinion, the result satisfies section 52(1)(q)(ii) for this use (internal
   software testing and demonstration of a police analytics system).

This is part of release blocker **RB-P14**: "whether the added commentary satisfies Copyright Act s.52(1)(q)(ii) for
the BNSS/NDPS PDFs is a legal call".

## 2. Who should do it

| | |
|---|---|
| Role | Legal reviewer named by the operator: for example the department's law officer, an Additional Public Prosecutor, or an empanelled advocate |
| Qualification | Practising knowledge of Indian criminal procedure (BNSS / former CrPC) and of the NDPS Act, including its amendment history. Point 4 needs working knowledge of the Copyright Act, 1957; if the criminal-law reviewer is not comfortable with that, a second reviewer can do point 4 alone. |
| Not needed | Any technical knowledge. The reviewer only reads two PDFs and fills the tables below. |

## 3. Time estimate

About 4–6 hours: BNSS commentary 5 pages, NDPS commentary 3 pages, plus spot checks against the Act text and the
copyright opinion. Add 1 hour if the reviewer drafts corrected wording.

## 4. Inputs (exact paths)

| Input | Path | Notes |
|---|---|---|
| BNSS PDF (commentary + Act) | `docs/tests/fixtures/kavach-docs/bnss-2023-gazette.pdf` | 254 pages: pages 1–5 commentary, then 249 Gazette pages. SHA-256 `5c6a7a4c7180509b203b14e96e5b8f2272631e866b18f99baf58495248f65896` |
| NDPS PDF (commentary + Act) | `docs/tests/fixtures/kavach-docs/ndps-act-1985-gazette.pdf` | 37 pages: pages 1–3 commentary, then 34 Gazette pages. SHA-256 `236331557c656b4d539631d090f825971f4721efaab738f94833428088562d09` |
| Commentary source text (one paragraph per line) | `docs/tests/fixtures/kavach-docs/build/commentary/bnss-2023.commentary.txt`, `docs/tests/fixtures/kavach-docs/build/commentary/ndps-1985.commentary.txt` | Same words as Part A; easier to quote |
| Build script (how Part A is joined to Part B) | `docs/tests/fixtures/kavach-docs/build/build-commentary.sh` and `docs/tests/fixtures/kavach-docs/build/add_commentary.py` | For the operator / developer only (section 5, step 6) |
| Source and licence record | `docs/tests/fixtures/kavach-docs/manifest.json` (entries `bnss-2023-gazette.pdf`, `ndps-act-1985-gazette.pdf`); `docs/reviews/ap-kavach-evalsets-evidence.md` (corpus table and "Licence note for the two Act PDFs") | Source URLs: BNSS from the PRS India mirror of Gazette No. 54 of 25-12-2023 (India Code returned an error on the day); NDPS from narcoticsindia.nic.in, Gazette No. 75 of 16-09-1985 |

The reviewer gets the two PDFs and this kit. Nothing from the evaluation question sets is needed, and none should be
sent.

## 5. Step-by-step

1. **Marking (point 2).** Open each PDF. On every commentary page check that:
   - the heading reads "Commentary (original, for test use)";
   - the footer reads "Part A: original commentary by the AP KAVACH test-corpus authors. Not part of the statutory
     text. Not legal advice.";
   - the first Gazette page follows directly after the last commentary page, with no commentary mark on it.
   Check also the PDF bookmarks (outline): there are two entries, one for the commentary and one for the Act.
2. **Disclaimer.** Read the "About this document" paragraphs (B-03..B-06, N-03..N-06). Is the statement that the
   commentary is not legal advice, and that the statute governs, adequate?
3. **Accuracy (point 1).** Go through the paragraph tables in section 6, one row per paragraph. Check each claim
   against the Act (Part B, or an authoritative current text where the paragraph talks about later law). Enter OK,
   CORRECT or QUERY, and for CORRECT write the corrected wording.
   - The NDPS PDF reproduces the Act **as enacted in 1985**. Statements about later amendments and case law in its
     commentary (N-07, N-24) must be right about today's law. Statements about the Act's text must be right about the
     1985 text.
   - The NDPS Part B text layer has OCR errors (N-08 says so). Check against the page image, not the copied text.
4. **Part B unchanged (point 3).** Leaf through Part B of each PDF and compare a sample of pages (first, last and five
   others) with the official Gazette copy. Look for any added mark, header or footer.
5. **Copyright opinion (point 4).** Give a short opinion: does an Act reproduced with this commentary meet section
   52(1)(q)(ii)? Is the commentary substantial enough to count as "commentary thereon or any other original matter"?
   Does the source matter: a PRS India mirror for BNSS rather than the e-Gazette or India Code? Should the PDFs carry
   any further notice?
6. **Operator / developer (optional, technical).** To prove Part B is byte-for-byte the downloaded Gazette, run
   `bash docs/tests/fixtures/kavach-docs/build/build-commentary.sh /tmp/commentary-check` from the repository root.
   The script checks the SHA-256 of the original Gazette PDFs (from git commit `2f825fa`) and rebuilds both files. The
   output hashes must equal the committed ones in section 4. Attach the output to the review.

## 6. Results form — per-paragraph tables

The ID is the paragraph's position in the commentary file. The cover lines (B-01/B-02, N-01/N-02) are the PDF's title
and subtitle. "Points to check" lists the claims in the paragraph. It is a reading aid, not a finding. Verdict: **OK**
(accurate), **CORRECT** (wrong or misleading; give corrected text), **QUERY** (needs discussion).

### 6.1 BNSS commentary (`bnss-2023.commentary.txt`, PDF pages 1–5)

| ID | Heading | Opens with | Points to check | Verdict | Corrected wording / comment |
|---|---|---|---|---|---|
| B-01 | Cover | "The Bharatiya Nagarik Suraksha Sanhita, 2023 (Act 46 of 2023)" | Act number and year | | |
| B-02 | Cover | "Commentary (original, for test use), followed by…" | Clear that what follows is commentary and then the unchanged Act | | |
| B-03 | About this document | "This file has two parts…" | Gazette citation: Extraordinary, Part II, Section 1, No. 54, New Delhi, 25 December 2023, CG-DL-E-25122023-250884; "reproduced unchanged" | | |
| B-04 | About this document | "Every page of Part A carries the heading…" | True on every commentary page (step 1) | | |
| B-05 | About this document | "The Act is reproduced together with this commentary on the basis of section 52(1)(q)(ii)…" | Correct statement of the provision | | |
| B-06 | About this document | "The commentary is an explanatory aid prepared for software testing…" | Disclaimer adequate; "does not include any amendment made after 25 December 2023" | | |
| B-07 | 1. Purpose and background | "The BNSS is the law of criminal procedure…" | Long title quoted; assent and publication 25-12-2023; Act No. 46 of 2023 | | |
| B-08 | 1. Purpose and background | "The BNSS replaces the Code of Criminal Procedure, 1973…" | s.531(1) repeal; s.531(2) savings for pending appeals, applications, trials, inquiries, investigations | | |
| B-09 | 1. Purpose and background | "Under section 1(3) the Act comes into force…" | Commencement by notification; "bulk of its provisions" in force from 1 July 2024 (are any provisions excepted?) | | |
| B-10 | 1. Purpose and background | "The BNSS is one of three criminal-law enactments of 2023…" | BNS replaces IPC; BSA replaces Indian Evidence Act 1872; provisos to s.173(1) and s.193(2) refer to BNS section numbers | | |
| B-11 | 1. Purpose and background | "Much of the structure of the CrPC is carried forward…" | Electronic information s.173(1); "irrespective of the area" s.173(1); audio-video recording s.105; forensic visit s.176(3) for 7 years or more; progress within 90 days s.193(3)(ii) | | |
| B-12 | 2. Structure of the Act | "The Act has 531 sections arranged in 39 chapters…" | 531 sections, 39 chapters, two Schedules; First Schedule classification; Second Schedule Form No. 1 = notice under s.35(3) | | |
| B-13 | 2. Structure of the Act | Table "Chapter / Sections / Subject" | Every chapter number, section range and subject (28 rows) | | |
| B-14 | 3. Notes on the main chapters | "Chapter V (arrest of persons)…" | s.35 arrest without warrant; ss.36–48 duties on arrest; ss.57–58 time limit; s.35(3) notice instead of arrest | | |
| B-15 | 3. Notes on the main chapters | "Chapters VI and VII (processes)…" | Summons and warrants; s.105 is in Chapter VII | | |
| B-16 | 3. Notes on the main chapters | "Chapters XI and XII (public order and preventive action)…" | Summary of the two chapters | | |
| B-17 | 3. Notes on the main chapters | "Chapter XIII (information to the police…)" | ss.173, 174, 175, 176, 185, 187, 193 and what each covers | | |
| B-18 | 3. Notes on the main chapters | "Chapters XIV and XV (jurisdiction and cognizance)…" | Summary | | |
| B-19 | 3. Notes on the main chapters | "Chapter XXXV (bail and bonds)…" | s.482 = anticipatory bail ("direction for grant of bail to a person apprehending arrest") | | |
| B-20 | 3. Notes on the main chapters | "Chapter XXXVI (disposal of property)…" | Summary | | |
| B-21 | Section 35 | "Section 35(1) lists the cases…" | Clause (a) in-presence arrest; clause (b) conditions for offences up to 7 years; s.35(3) notice (Form No. 1); s.35(7) DSP permission where < 3 years and the person is infirm or above sixty | | |
| B-22 | Sections 47 and 48 | "Section 47(1) requires the officer arresting without a warrant…" | s.47(1) grounds; s.47(2) right to bail for bailable offences; s.48(1) relative/friend and designated police officer in the district; s.48(3) entry in the police-station book | | |
| B-23 | Section 58 | "Section 58 limits police custody…" | Not beyond 24 hours without a Magistrate's special order under s.187; journey time excluded | | |
| B-24 | Section 58 | "In short: the longest a person arrested without a warrant…" | Summary of B-23; Article 22(2) of the Constitution; corresponds to CrPC s.57; s.57 BNSS "without unnecessary delay" | | |
| B-25 | Section 105 | "The process of a search of a place…" | Applies to Chapter VII and s.185 searches; "preferably a mobile phone"; recording forwarded to the DM, SDM or JMFC "without delay" | | |
| B-26 | Section 173 | "Section 173(1) is the provision under which a First Information Report is registered…" | Quoted words "irrespective of the area where the offence is committed"; description of "Zero FIR"; statement that the section does not set out the transfer procedure | | |
| B-27 | Section 173 | "The information may be given orally or by electronic communication…" | Oral information reduced to writing, read over, signed; e-information "signed within three days"; book in the form the State prescribes | | |
| B-28 | Section 173 | "The provisos to section 173(1) require…" | Woman officer for the listed sexual offences; arrangements for disabled informants | | |
| B-29 | Section 173 | "Section 173(2) requires a copy of the information…" | Free copy s.173(2); preliminary enquiry s.173(3): DSP permission, 3–7 years, 14 days; s.173(4) to SP, then Magistrate; corresponds to CrPC s.154; what is new | | |
| B-30 | Section 176 | "On reason to suspect a cognizable offence…" | Report to Magistrate; rape victim's statement at residence, woman officer, audio-video; s.176(3) forensic expert for 7 years or more, from State notification "within five years" | | |
| B-31 | Section 187 | "Section 187 is the 'special order' that section 58 refers to…" | 15 days in the whole, in parts, during the first 40 or 60 days; s.187(3) 90 / 60 day totals and the offence classes; default bail; corresponds to CrPC s.167 | | |
| B-32 | Section 193 | "Section 193(1) requires every investigation…" | s.193(2): BNS ss.64, 65, 66, 67, 68, 70, 71 and POCSO ss.4, 6, 8, 10; two months from recording of information | | |
| B-33 | Section 193 | "In short: under the BNSS the investigation of a rape offence…" | Summary of B-32; CrPC s.173(1A) "as amended in 2018" two-month limit | | |
| B-34 | Section 193 | "Section 193(3) requires the officer in charge…" | Report incl. electronic communication; clauses (a)–(i); sequence of custody of electronic devices; s.193(3)(ii) progress within 90 days; corresponds to CrPC s.173 | | |
| B-35 | Section 531 | "Section 531(1) repeals the Code of Criminal Procedure, 1973…" | s.531(2)(a) pending matters continue under the CrPC | | |

### 6.2 NDPS commentary (`ndps-1985.commentary.txt`, PDF pages 1–3)

| ID | Heading | Opens with | Points to check | Verdict | Corrected wording / comment |
|---|---|---|---|---|---|
| N-01 | Cover | "The Narcotic Drugs and Psychotropic Substances Act, 1985 (Act 61 of 1985), as enacted" | Act number; "as enacted" | | |
| N-02 | Cover | "Commentary (original, for test use), followed by…" | As B-02 | | |
| N-03 | About this document | "This file has two parts…" | Gazette citation: Extraordinary, Part II, Section 1, No. 75, New Delhi, 16 September 1985 | | |
| N-04 | About this document | "Every page of Part A carries the heading…" | True on every commentary page | | |
| N-05 | About this document | "The Act is reproduced together with this commentary on the basis of section 52(1)(q)(ii)…" | As B-05 | | |
| N-06 | About this document | "The commentary is an explanatory aid prepared for software testing…" | Disclaimer adequate | | |
| N-07 | Important: this is the Act as enacted in 1985 | "Part B is the Act as originally enacted…" | Amendments 1989, 2001, 2014, 2021 "among others"; Chapter IV punishments as enacted (generally 10–20 years RI) later restructured by small / commercial / intermediate quantity; s.37 as enacted (cognizable) later recast to restrict bail; is the warning strong enough? | | |
| N-08 | Important: this is the Act as enacted in 1985 | "Part B is a scan of the printed Gazette with a machine-generated text layer…" | OCR examples ("1905" for "1985" in s.1(1), Chapter V heading, sub-section numbers); is it clear the page image governs? | | |
| N-09 | 1. Purpose and background | "The long title describes the NDPS Act as…" | Long title quoted; assent and publication 16-09-1985; Act No. 61 of 1985 | | |
| N-10 | 1. Purpose and background | "Before 1985 the law on narcotic drugs was spread across…" | Opium Act 1857, Opium Act 1878, Dangerous Drugs Act 1930; s.82(1) repeal, s.82(2) savings; psychotropic substances newly covered; the Schedule | | |
| N-11 | 1. Purpose and background | "The Act gives effect to India's obligations…" | s.2 "International Convention" incl. the 1961 Single Convention and the 1971 Convention; s.4(2)(b) | | |
| N-12 | 2. Structure of the Act | "As enacted the Act has 83 sections in six chapters…" | 83 sections, six chapters, one Schedule | | |
| N-13 | 2. Structure of the Act | Table "Chapter / Sections / Subject" | Six rows: chapter numbers, section ranges, subjects (as enacted) | | |
| N-14 | 3. Notes on the chapters | "Chapter II (authorities and officers)…" | s.4(1), s.4(3) authority, s.7 State officers | | |
| N-15 | 3. Notes on the chapters | "Chapter III (prohibition, control and regulation)…" | s.8 prohibition and its exceptions; power to permit / regulate (opium poppy) | | |
| N-16 | 3. Notes on the chapters | "Chapter IV (offences and penalties)…" | ss.15–25 by substance (15 poppy straw, 20 cannabis, 21 manufactured drugs, 22 psychotropic); s.27; s.31 15–30 years as enacted; s.35 culpable mental state; s.37 cognizable; s.39 release of addicts for treatment | | |
| N-17 | 3. Notes on the chapters | "Chapter V (procedure)…" | ss.41, 42, 43, 50, 52, 55, 57 (48 hours), 58, 64 (immunity) | | |
| N-18 | 3. Notes on the chapters | "Chapter VI (miscellaneous)…" | s.69 good faith; s.71 treatment centres; s.82 repeal | | |
| N-19 | Section 2 | "Section 2 defines the terms…" | Defined terms listed; "psychotropic substance" = in the Schedule | | |
| N-20 | Section 42 | "An officer of the departments named in section 42(1)…" | Departments named; rank "superior to a peon, sepoy or constable"; sunrise–sunset; written information; the night-search proviso; s.42(2) copy "forthwith" (as enacted) | | |
| N-21 | Section 50 | "Section 50 protects a person who is about to be searched…" | Applies to searches under ss.41, 42, 43; s.50(1) Gazetted Officer of a s.42 department or Magistrate | | |
| N-22 | Section 50 | "In short: under section 50 a person who is about to be searched…" | Summary of N-21 | | |
| N-23 | Section 50 | "Under section 50(2) the officer may detain the person…" | s.50(2), (3), (4) as enacted | | |
| N-24 | Section 50 | "The Supreme Court has treated section 50 as an important safeguard…" | *State of Punjab v. Baldev Singh* (1999), Constitution Bench: duty to inform and effect of non-compliance; s.50 applies to a person, not a vehicle or premises; later amendments added sub-sections | | |
| N-25 | Sections 51, 52 and 57 | "Section 51 applies the Code of Criminal Procedure, 1973…" | s.51; s.52(1) grounds; s.52(3) forwarding to the police station or a s.53 officer; s.57 report within 48 hours | | |

### 6.3 Overall findings

| Question | Answer (Yes / No / Qualified) | Reason |
|---|---|---|
| Every commentary page carries the heading and footer (step 1) | | |
| A reader can always tell commentary from Act text | | |
| Part B appears unaltered against the official Gazette (step 4; attach step 6 output if run) | | |
| The commentary is accurate, after the corrections listed above | | |
| The NDPS "as enacted" warning (N-07) is adequate for a police user | | |
| In my opinion the reproduction meets Copyright Act s.52(1)(q)(ii) for internal testing and demonstration | | |
| Any further notice or change needed before release | | |

Reviewer: ____  Designation / enrolment no.: ____  Date: ____  Verdict: ACCEPTED / ACCEPTED WITH CORRECTIONS / NOT ACCEPTED

## 7. Pass criteria

- Sections 6.1 and 6.2 have a verdict on every row, and every CORRECT has corrected wording.
- Section 6.3: marking, separation and "Part B unaltered" are all **Yes**, and the copyright question is **Yes** or
  **Qualified** with conditions the operator can meet.
- The verdict is **ACCEPTED**, or **ACCEPTED WITH CORRECTIONS** once the corrections have been applied (see section 8).

## 8. How the result closes the item

| | |
|---|---|
| File | `docs/reviews/kavach-act-commentary-legal-review-<YYYY-MM-DD>.md`: sections 6.1–6.3 filled and signed (a scan of a signed paper copy can be committed beside it as PDF) |
| Check | **No machine check reads this file.** It is a human-gate item. Neither `p14.sh` nor `p19.sh` looks for a legal review. |
| Blocker | **RB-P14** (manifest `release_blockers`), the s.52(1)(q)(ii) clause; done report §8 item 3 ("a legal confirmation of the Act-PDF commentary"); `docs/reviews/ap-kavach-evalsets-evidence.md` licence note ("remains a legal judgement for the operator") |
| Who records closure | The operator, in the RB-P14 closure note, citing the review file |

If corrections are needed: a developer edits the `.commentary.txt` files, re-runs `build-commentary.sh`, copies the
two PDFs into `docs/tests/fixtures/kavach-docs/` and updates the recorded hashes. The script header lists where the
hashes are recorded. Any change to the PDFs changes their SHA-256. The evaluation environment must then re-ingest
the corpus, and the affected evaluation runs must be repeated. Plan the corrections before the final release runs, not
after.

## 9. What to send back

1. The filled tables (sections 6.1–6.3), signed, with the reviewer's name and designation or enrolment number.
2. The corrected wording for every CORRECT row, ready to paste.
3. The copyright opinion (a few sentences is enough), including any notice the reviewer wants added.
4. If step 6 was run: its output (the two rebuilt hashes).
