# Kit 3 — Telugu native-speaker review

## 1. Purpose

All Telugu text in the KAVACH and pilot apps is a **draft**. It was written by the development team and AI tools,
not by a native speaker in a police setting. Before release, a native Telugu speaker must check four things:

| Part | What | Why it matters |
|---|---|---|
| A | The Telugu screen text (buttons, menus, labels, messages) of five apps | Officers must understand every screen; wrong words in sign-off screens can mislead |
| B | The bilingual watermark on draft PDFs: **"DRAFT — NOT AN OFFICIAL DOCUMENT / ముసాయిదా — అధికారిక పత్రం కాదు"** | Printed on every page of an unsigned AI-generated PDF; it must not be misread as an official document |
| C | The "AI draft alert" labels in the Social Media app (PPB-005) | They tell an officer that an alert came from AI and needs a sign-off before any action |
| D | Telugu **answers** produced by KAVACH, and the Telugu **questions** in the rehearsal and development sets | Answers must be correct, natural, formal Telugu; questions must sound like a real officer |

The review also fills a **terminology table** (section 6.5), so the same English term is always translated the same
way.

## 2. Who should do it

| | |
|---|---|
| Role | Telugu language reviewer named by the operator (manifest `operator_inputs_needed`: "Telugu native review (UX copy, names, districts)") |
| Qualification | Native Telugu speaker from Andhra Pradesh, with **formal / official Telugu** (government or police correspondence). Experience with AP Police terms (FIR, charge sheet, station house officer, ranks) is strongly preferred; a serving or retired AP Police officer or a police-department translator is ideal. Comfortable with a spreadsheet. |
| Second pair of eyes (recommended) | A field officer (SI / CI rank) who uses the apps, for part C and the terminology table |
| Not needed | Programming knowledge |

## 3. Time estimate

| Part | Volume | Estimate |
|---|---|---|
| A — KAVACH (`kavach-ui`) + platform login (`platform-web`) | 733 + 201 strings | 1.5–2 days |
| A — DOPAMS, Forensic, Social Media UIs | 990 + 322 + 1,021 strings | 3–4 days (can follow later; see pass criteria) |
| B — watermark | 1 line, rendered in a PDF | 15 minutes |
| C — AI-draft alert labels | 13 strings + sign-off strings | 1 hour |
| D — answers and questions | about 20–30 answers, 20 questions | 3–4 hours |
| Terminology table | | 2 hours, alongside part A |

## 4. Inputs (exact paths)

| Input | Path |
|---|---|
| Telugu UI text | `apps/kavach-ui/src/locales/te.ts`, `apps/platform-web/src/locales/te.ts`, `apps/dopams-ui/src/locales/te.ts`, `apps/forensic-ui/src/locales/te.ts`, `apps/social-media-ui/src/locales/te.ts` |
| English source of the same text | `en.ts` in the same folders (same keys) |
| Spreadsheet export of both (made by the operator, step 1) | `docs/reviews/kits/out/telugu-review-<app>.csv`, produced by `docs/reviews/kits/tools/export-telugu-review.mjs` |
| Watermark text (code) | `packages/api-integrations/src/reports/pdf-generator.ts` (`DRAFT_NOTICE_EN`, `DRAFT_NOTICE_TE`); contract `docs/spec/ap-kavach/contracts/api.openapi.yaml` (`/reports/generate/pdf` watermark) |
| AI-draft alert labels | `apps/social-media-ui/src/locales/te.ts`, keys `ai_draft.*` and `errors.ai_draft_pending` (around lines 1101–1114); sign-off sheet keys `signoff.*` in the same file and in `apps/dopams-ui`, `apps/forensic-ui`, `apps/kavach-ui` |
| Telugu development questions | `apps/kavach-api/eval/sets/dev-hybrid.v1.json`, items **DH-12 … DH-18** (`"language": "te"`) |
| Telugu rehearsal questions | `apps/kavach-api/eval/sets/rehearsal.v1.json` (11 items with `"language": "te"`) and `apps/kavach-api/eval/sets/alt-schema.v1.json` (2 items); both sets are still `"status": "draft"` and wait for this review (`deploy/kavach-demo/README.md` §10 steps 4–5) |
| Telugu answers | See step 5 |
| District and place names | `apps/cctns-simulator/data/ap-hierarchy.json` (field `name_te`); `deploy/kavach-demo/boundaries/ap-districts.osm.geojson` (property `name_te`, from OpenStreetMap `name:te` where present) |

**Never use the SEALED or MIXED sets** (`sealed.v1.json`, `mixed.v1.json`) for this review. They are held-back test
sets and must not be shown to anyone who might later tune the system. Their own Telugu review, which the done report
§8 item 3 mentions, is a separate operator task under the held-back-set custody rules and is not covered here.
Rules for that separate review (added 2026-12-07):
- A different native reader from the one who does this kit, who signs that they will not work on prompts, dictionaries
  or question sets for KAVACH afterwards.
- The operator prints or shows only the Telugu question text of `sealed.v1.json` / `mixed.v1.json` on a machine they
  control. No copy leaves it, and nothing goes into the repository, a shared drive or a chat tool.
- The reader marks each question "natural / awkward / wrong", with a corrected wording for the last two.
- The result file `docs/reviews/kavach-telugu-heldback-review-<YYYY-MM-DD>.md` holds only counts and question ids,
  never question text. Corrections are applied by the operator, who then re-records the set's sha256 in the manifest.

## 5. Step-by-step

### Step 1 — operator: prepare the spreadsheets and samples

```bash
# from the repository root (needs node and npm ci for the typescript package)
node docs/reviews/kits/tools/export-telugu-review.mjs            # all five apps -> docs/reviews/kits/out/
node docs/reviews/kits/tools/export-telugu-review.mjs --app kavach-ui   # one app
```

Each CSV opens in Excel, LibreOffice or Google Sheets (UTF-8 with BOM, so Telugu displays correctly). Columns:
`app, key, english, telugu, flag, verdict, corrected_telugu, comment`. `flag` marks `SAME_AS_EN` (the Telugu value is
identical to English; often correct for "KAVACH" or numbers, sometimes untranslated), `MISSING_TE`, and `PLACEHOLDER`.
`docs/reviews/kits/out/` is git-ignored; commit only the filled review.

Then prepare the samples for parts B and D (steps 3 and 5).

### Step 2 — reviewer: part A, screen text

For each row:
1. Read the English, then the Telugu. Imagine it on a phone screen, as a button or label.
2. In `verdict` write **OK**, **CHANGE** (and put your text in `corrected_telugu`) or **QUERY** (explain in
   `comment`).
3. Things to check:
   - meaning is the same as the English; nothing added or lost;
   - formal, polite register (మీరు form; buttons usually in the polite imperative, e.g. "…చేయండి");
   - consistent terms (use and fill the terminology table, section 6.5);
   - spelling, including వ్రాయండి / రాయండి-type and మళ్ళీ / మళ్లీ-type variants: pick one per term;
   - **keep `{{name}}`-style placeholders exactly as they are** (they are filled in by the app; rows flagged
     `PLACEHOLDER`); you may move them within the sentence;
   - length: very long text on buttons and navigation may not fit on a phone. Suggest a shorter form in `comment`.
4. Do KAVACH (`kavach-ui`) and `platform-web` first. They are in the demo.

### Step 3 — reviewer: part B, the watermark

The operator shows the reviewer the line in **two forms**: as text, and as printed in a sample PDF.
To produce a sample PDF, a developer calls `POST /api/v1/reports/generate/pdf` on a test DOPAMS or Social Media
instance with any short synthetic text and no sign-off. The unit test
`packages/api-integrations/src/__tests__/pdf-page-stamp.test.ts` also exercises the stamp.

Check:
1. "ముసాయిదా — అధికారిక పత్రం కాదు" means exactly "DRAFT — NOT AN OFFICIAL DOCUMENT". It must be clear and strong
   enough that no reader would take the page for an official document. Is "ముసాయిదా" the right word for an
   unapproved draft in AP government use?
2. In the PDF, every Telugu letter, vowel sign and conjunct is **drawn correctly** (no broken or detached vowel signs,
   no boxes). The Telugu is drawn with the Noto Sans Telugu font, and the dash and slash come from another font.
3. It appears at the top of every page.

### Step 4 — reviewer: part C, AI-draft alert labels

In `telugu-review-social-media-ui.csv`, filter the `key` column on `ai_draft.` and `errors.ai_draft_pending`, then on
`signoff.`. These labels appear on an alert that the AI created and that no officer has signed off yet. The officer
must understand:
- this alert is an **AI suggestion**, not yet a real alert;
- nothing can be done with it (assign, escalate, convert to case, export, share, close) until it is signed off;
- **concur** turns it into a normal alert, and **reject** dismisses it with the officer's reason recorded.

Check that "AI సూచన — సమీక్ష పెండింగ్‌లో ఉంది" (badge) is clear at a glance, and that the word for "sign off" is
the same everywhere (see the terminology table: ఆమోదం / సంతకం / ఆమోద సంతకం are all in use today).

### Step 5 — operator + reviewer: part D, Telugu answers and questions

**Questions.** The reviewer reads every Telugu question in `dev-hybrid.v1.json` (DH-12..DH-18),
`rehearsal.v1.json` (11 Telugu items) and `alt-schema.v1.json` (2 Telugu items), as exported by the operator. For each
question, check that it is natural for an AP officer and has the same meaning as intended. The `note` field or the
English twin question shows the intent. The questions contain synthetic names and places; do not treat them as real.

**Answers: choose one source** (synthetic data only, never the SEALED or MIXED sets):

- **Source 1 — a rehearsal run (preferred once the demo VM exists; kit 5).** Every rehearsal run writes
  `docs/reviews/kavach-rehearsal-<runId>-presentation.csv`. It has one row per question with the full answer text in
  the `answer_text` column (columns: `question_id, id, category, question, answer_text, score`). Filter to the Telugu questions (category `TELUGU`, plus the Telugu DOCS / MIXED / IMAGE items)
  and review those answers.
- **Source 2 — a development run on a laptop** (needs Docker, `npm ci`, the LLM key in the shell):

  ```bash
  export GEMINI_API_KEY='<from the operator secret store>'            # shell only, never a file
  eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh up)"
  (cd apps/kavach-api && npx tsx scripts/dev-hybrid.ts --only DH-12,DH-13,DH-14,DH-15,DH-16,DH-17,DH-18 --runs 2 \
      --out "$PWD/../../docs/reviews/kits/out/dev-hybrid-te.json")
  bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh down
  ```

  `dev-hybrid.ts` refuses the SEALED and MIXED files. It writes each answer (`results[].answer`) into the JSON in full
  (the 400-character cut was removed on 2026-12-07).
  (`eval-env.sh up` loads the held-back sets into its throwaway database for other checks; this kit never reads them.)
- **Source 3 — the KAVACH screen.** On the demo VM or a test instance, sign in, switch the language to Telugu, ask the
  Telugu questions above, and take screenshots of the answers.

For each answer, the reviewer checks:
- correct, fluent, formal Telugu; no English words left where a Telugu term is usual (numbers, "FIR" and section
  numbers may stay as used in AP practice: record your choice in the terminology table);
- numbers, dates and district names match the question and the table shown with the answer;
- **no placeholder** such as `[PERSON_1]` or `[PHONE_1]` shows in the final answer (this would be a masking defect:
  report it, but do not include the answer text anywhere outside the review file);
- citation markers like [1] stay attached to the right sentence;
- the answer does not sound more certain than the data allows.

## 6. Results forms

### 6.1 Part A — screen text (one per app)

Use the CSV columns `verdict`, `corrected_telugu` and `comment`. Then summarise here:

| App | Strings | OK | CHANGE | QUERY | Reviewed by | Date |
|---|---|---|---|---|---|---|
| kavach-ui | 733 | | | | | |
| platform-web | 201 | | | | | |
| dopams-ui | 990 | | | | | |
| forensic-ui | 322 | | | | | |
| social-media-ui | 1,021 | | | | | |

### 6.2 Part B — watermark

| Check | Result (Yes / No) | Comment / proposed text |
|---|---|---|
| Telugu means exactly "DRAFT — NOT AN OFFICIAL DOCUMENT" | | |
| Wording is strong and clear enough for an AP official reader | | |
| Glyphs render correctly in the sample PDF (no broken conjuncts or vowel signs, no boxes) | | |
| Appears at the top of every page of the sample | | |

### 6.3 Part C — AI-draft alert labels

| Key | Current Telugu | Verdict | Corrected Telugu / comment |
|---|---|---|---|
| ai_draft.badge | AI సూచన — సమీక్ష పెండింగ్‌లో ఉంది | | |
| ai_draft.panel_title | AI సూచన — సమీక్ష పెండింగ్‌లో ఉంది | | |
| ai_draft.explainer | (long; see CSV) | | |
| ai_draft.review_signoff | సమీక్షించి సంతకం చేయండి | | |
| ai_draft.reject | AI సూచనను తిరస్కరించండి | | |
| ai_draft.signoff_title | AI వర్గీకరణపై సంతకం చేయండి | | |
| ai_draft.signoff_summary | (see CSV) | | |
| ai_draft.actions_blocked | AI వర్గీకరణపై సంతకం చేసే వరకు చర్యలు నిలిపివేయబడ్డాయి. | | |
| ai_draft.rejected_badge | AI సూచన తిరస్కరించబడింది | | |
| ai_draft.rejected_title | AI సూచన తిరస్కరించబడింది | | |
| ai_draft.rejected_reason | కారణం | | |
| ai_draft.signed_off | వర్గీకరణపై సంతకం చేయబడింది — ఇది ఇప్పుడు సాధారణ హెచ్చరిక. | | |
| errors.ai_draft_pending | (see CSV) | | |

### 6.4 Part D — questions and answers

| # | Source (set + item id, or run id + row) | Question OK? | Answer language OK? | Facts match the table? | Placeholder visible? | Comment / corrected text |
|---|---|---|---|---|---|---|
| 1 | | | | | | |
| 2 | | | | | | |
| … | | | | | | |

Summary: questions reviewed ___ (OK ___), answers reviewed ___ (acceptable ___). Defects to report: ___.

### 6.5 Terminology consistency table

The first rows are pre-filled from the locale files. They show terms that are **already translated more than one
way** today. The reviewer picks one recommended form per term and adds any other recurring term.

| English term | Where it appears | Current Telugu form(s) found | Recommended form | Use for | Comment |
|---|---|---|---|---|---|
| Alerts | kavach-ui `nav.alerts`; dopams-ui `app.page_alerts`; social-media-ui `dashboard.alerts` | హెచ్చరికలు (8×) / అలర్ట్‌లు (2×, social-media-ui) | | | |
| Sign-off (the decision record) | `signoff.*`, `nav.signoff` across apps | ఆమోదం (28×) / సంతకం (27×) / ఆమోద సంతకం (kavach-ui nav) — "approval" vs "signature" | | | |
| Concur | `signoff.concur` vs `ai_draft.signoff_summary` (social-media-ui) | ఏకీభవిస్తున్నాను / సమ్మతించండి | | | |
| Reject (button) | `signoff.reject` vs `escalation.reject`, `legal.reject` | తిరస్కరించండి (6×) / తిరస్కరించు (2×) | | | |
| Rejected (status) | kavach-ui `detail.status.REJECTED` vs `eval.status.REJECTED` | తిరస్కరించారు / తిరస్కరించబడింది | | | |
| Approve (button) | dopams-ui `escalation.approve`; social-media-ui `reports.approve` | ఆమోదించు / ఆమోదించండి | | | |
| Retry | dopams-ui `common.retry` vs `ingestion.retry` | మళ్ళీ ప్రయత్నించండి / మళ్ళీ ప్రయత్నించు; spelling మళ్లీ (55×) vs మళ్ళీ (12×) | | | |
| Evidence | platform-web `audit.evidence` vs social-media-ui `reports.evidence` | ఆధారం / సాక్ష్యం; note ఆధారం is also used for the sign-off **basis** (`signoff.basis`) | | | |
| Basis (officer's reason for a sign-off) | `signoff.basis` | ఆధారం | | | |
| Closed (status) | kavach-ui `alerts.status_closed`; social-media-ui `dashboard.funnel_closed` | మూసివేసినవి / మూసివేయబడింది | | | |
| Category | social-media-ui `filter.category` vs `legal.test_category` | విభాగం / వర్గం | | | |
| Sign out | kavach-ui `common.sign_out`; platform-web `shell.sign_out` | సైన్ అవుట్ చేయండి / సైన్ అవుట్ | | | |
| FIR | kavach-ui (27 strings), dopams-ui (9) | Latin "FIR" / "FIRలు" in the UI; Telugu-script ఎఫ్ఐఆర్ in the Telugu questions (dev-hybrid) | | | |
| Draft | watermark; forensic-ui `dashboard.reports_draft`; kavach-ui `renderer.document` | ముసాయిదా | | | |
| Pending | `signoff.status_pending`, `ai_draft.badge` | పెండింగ్ (transliteration) | | | |
| AI | across apps | "AI" in Latin script | | | |
| Classification | `ai_draft.*` | వర్గీకరణ | | | |
| Police station | all apps | పోలీస్ స్టేషన్ | | | |
| District names | hierarchy, boundaries, UI examples | e.g. గుంటూరు, విశాఖపట్నం, కర్నూలు (check against official AP spellings) | | | |
| Rank / designation (SI, CI, DSP, SP) | sign-off sheets | (reviewer to list) | | | |
| Charge sheet / final report | answers, DOPAMS | (reviewer to list) | | | |

## 7. Pass criteria

- **Release of the KAVACH demo:** parts B, C and D done, and part A done for `kavach-ui` and `platform-web`, with no
  open QUERY. All CHANGE items are either applied by a developer or accepted by the operator as a known gap.
- **Production use of DOPAMS / Forensic / Social Media in Telugu:** part A done for those three apps as well.
- The terminology table has one recommended form for every listed term.
- Rehearsal and alternate-schema Telugu questions are approved (or corrected) **before** the sets are frozen
  (`"status": "frozen"`, `deploy/kavach-demo/README.md` §10). Changing a question after freezing needs a new set
  version.
- Any placeholder (`[PERSON_n]` etc.) seen in an answer is reported to the operator as a defect.

## 8. How the result closes the item

| | |
|---|---|
| Files | `docs/reviews/kavach-telugu-review-<YYYY-MM-DD>.md` with sections 6.1–6.5 filled and signed; the filled CSVs committed beside it as `docs/reviews/kavach-telugu-review-<YYYY-MM-DD>-<app>.csv` |
| Check | **No machine check reads these files.** `p19.sh` prints the human note "release: Telugu native review signed". `scripts/check-locales.mjs` only checks that every key has a non-empty Telugu value; it says nothing about quality. |
| Items closed | Manifest `operator_inputs_needed` "Telugu native review (UX copy, names, districts)"; done report §8 items 3 (for the non-held-back sets) and 7 ("Telugu native review"); `deploy/kavach-demo/RELEASE-CHECKLIST.md` B6 and §G step 8/12; FR-016 operator item O-1 (header of `apps/kavach-ui/src/locales/te.ts`); `deploy/kavach-demo/boundaries/README.md` ("Telugu names … draft until the Telugu native review is signed") |
| Follow-up | A developer applies the CHANGE rows to the `te.ts` files (and the watermark constant, which is a contract value in `api.openapi.yaml`, so that change needs a contract amendment). Then `node scripts/check-locales.mjs` and the UI tests must pass. |

## 9. What to send back

1. The filled CSV per app (`verdict`, `corrected_telugu`, `comment`).
2. Sections 6.2–6.5 filled (the watermark, AI-draft labels, questions and answers, terminology table).
3. Any defect found in an answer: the run id or file, the item id, and what is wrong. Do not paste answer text into
   chat or e-mail; refer to the row.
4. Reviewer name, background (native speaker, police or official-language experience) and date.
