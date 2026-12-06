# Kit 1 — Human review of the image-analysis test (IMAGES10, P14-X3)

Hand this kit to the image reviewer. Only step A in section 5 needs a technical operator; everything else is for the
reviewer and needs no technical knowledge.

## 1. Purpose

KAVACH can describe a photo and answer a question about it. Before release, a person must check that the answers for
ten test photos contain **no factual errors**: a wrong number plate, wrong count, an object that is not there, or a
wrong colour. The pass rule is 0 errors over the 10 images (TS-FR006-HUMAN-01, AC-006-3, THR-FR006-REVIEW).

On 2026-12-05 a Claude agent did this review because no human was available. The operator authorised it, and it is
marked **NON-HUMAN** (`docs/reviews/kavach-image-review-2026-12-05.md`). It found 0 errors. It does not count as the
human verdict: release blocker **RB-P14** stays open until a person signs a review.

## 2. Who should do it

| | |
|---|---|
| Role | Image reviewer named by the operator (the AMB-12 / RB-P14 "image reviewer") |
| Qualification | Reads **English and Telugu** fluently: 4 of the 10 answers (img02, img05, img08, img09) are in Telugu. Good eyesight and a screen that shows the photos at full size. Not a developer. Should not have written the test photos or their ground truth. Familiarity with Indian number plates helps. |
| Operator / developer support | Needed only for step A in section 5 (making a fresh export), which needs Docker and the LLM key |

## 3. Time estimate

- Operator: about 30–45 minutes to make a fresh export (section 5, step A). Skip this for option B.
- Reviewer: 2–3 hours for 10 images, including the three ground-truth questions in section 6.

## 4. Inputs (exact paths)

| Input | Path |
|---|---|
| The 10 test photos | `docs/tests/fixtures/images/img01-street-car-plate.jpg` … `img10-liquor-seizure.jpg` |
| Question and language for each photo | `docs/tests/fixtures/images/manifest.json` |
| What the author says is in each photo (ground truth) | `docs/tests/fixtures/images/ground-truth.json` |
| The agent review (for comparison only, after you have formed your own view) | `docs/reviews/kavach-image-review-2026-12-05.md` |
| The fresh export to review (option A) | `docs/reviews/kavach-image-review-<YYYY-MM-DD>.md`, made in step A |
| Rule source | `docs/spec/ap-kavach/lld/FR-006.md` (§IMAGES10), check `docs/spec/ap-kavach/pipeline/checks/p14.sh` (P14-X3) |

All photos are synthetic test images. They show no real person, case or vehicle.

## 5. Step-by-step

### Step A — operator: make a fresh export (option A, recommended)

A fresh export tests today's model and prompt. It needs Docker, the repository dependencies (`npm ci`) and the LLM key
in the shell. Never write the key to a file, and never print it.

```bash
# from the repository root, on the release branch
export GEMINI_API_KEY='<from the operator secret store>'           # shell only
eval "$(bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh up)"   # throwaway kavach DB + MinIO; sets IMAGE_POLICY=testing, PII_ENCRYPTION_KEY, MINIO_*
npm --workspace apps/kavach-api run eval -- --set IMAGES10 --export "$PWD/docs/reviews/"
bash docs/spec/ap-kavach/pipeline/checks/lib/eval-env.sh down
```

Notes:
- Pass an **absolute** export path (`"$PWD/docs/reviews/"`). `npm --workspace` runs the script inside `apps/kavach-api`,
  so the plain `--export docs/reviews/` written in the script usage text would put the file in
  `apps/kavach-api/docs/reviews/`, where P14-X3 does not look.
- The file is named `kavach-image-review-<date>.md`, where `<date>` is the **UTC** date. A run before 05:30 IST gets
  the previous day's date. A run on the same UTC date as an existing export **overwrites** that file.
- The command refuses to run without `IMAGE_POLICY=testing`, `PII_ENCRYPTION_KEY`, the MinIO settings, the kavach
  database and a configured LLM provider. `eval-env.sh up` provides all of them except the key.
- The export holds only model output and the photo hashes. Commit it unfilled first, so the reviewer's changes show up
  as a separate commit.

### Step A′ — operator: option B, re-review the existing outputs (no LLM run)

If the operator prefers not to re-run the model, the reviewer reviews the model output already recorded in
`docs/reviews/kavach-image-review-2026-12-05.md`. Then the reviewer's section **replaces** the agent's "Reviewer
findings" section in that file (see section 9). Git keeps the agent's version. This option checks the model output
of 2026-12-05, not the current model.

### Step B — reviewer: review each image

Do this for each of the 10 sections in the export (`## 1. img01…` to `## 10. img10…`):

1. Open the photo file at full size. Look at it carefully **before** you read the model's text.
2. Read the model's lines: Description, Objects, Text, Plates, Answer.
3. For every statement, ask: *is this false about the photo?* Count one factual error for each false statement:
   - a wrong letter or digit in a number plate or in text read from the photo;
   - a wrong count (for example "three packets" when there are four);
   - an object, person or vehicle that is not in the photo;
   - a wrong colour or other visible attribute;
   - a wrong answer to the question asked.
4. Do **not** count:
   - things the model left out (omissions);
   - careful, hedged statements that are true ("appears to be");
   - claims that cannot be checked but fit the photo (for example a car make you cannot confirm). Note them instead.
5. Punctuation inside read text (an em dash "—" read as "-", a middle dot "·" read as "-"): decide whether you count it
   as an error, apply the same rule to every image, and write your rule down (section 6, question 4).
6. Write the count and a short note in the results table. For a Telugu answer, also note whether the Telugu is
   correct and natural.
7. Only after you finish all 10, compare with the agent review. Where you disagree with it, say so in the note.

### Step C — reviewer: answer the ground-truth questions (section 6)

### Step D — reviewer: fill and sign the results form (section 7)

## 6. Ground-truth questions you must decide

The agent reported three doubts about the ground truth (`ground-truth.json`). The ground truth was not edited. Give a
yes/no and a reason for each:

| # | Image | Doubt raised by the agent | Your decision |
|---|---|---|---|
| 1 | img06 seizure memo | The ground truth lists `plates: ["AP 00 XY 0042"]`, but that registration appears only as **text in the document**, not on a physical number plate. The model put it under Text and said "Plates: none". Is "Plates: none" an error? | |
| 2 | img09 accident scene | The ground truth says the car's front plate "is blurred and not readable". The agent says the last character "2" is readable, and the model output "Text: 2". Is the "2" correct, and should the ground truth be corrected? | |
| 3 | img06 and img08 | The ground truth text uses "—" (img06 header) and "·" (img08: "POLICE STATION · TEST TOWN"). The model wrote "-". Is a separator glyph a factual error? (If yes, img08 has 1 error and the test **fails**.) | |
| 4 | all | Your punctuation rule (step B.5), applied to all 10 images | |
| 5 | img09 | The model says the damage is "at the front bumper and headlight". The agent judged the headlamp intact but the wording locational. Is this false? | |

Do not edit `ground-truth.json`. If you think it is wrong, say so here; the operator decides about any change.

## 7. Results form

Copy this into the review file, replacing the existing "Reviewer findings" table, or fill the empty table the export
already contains.

```markdown
## Reviewer findings

> **HUMAN REVIEW.** Performed by <full name>, <role / designation>, on <YYYY-MM-DD>. I opened and inspected each of the
> 10 image files myself and compared them with the model output above. Definition applied: <one sentence, e.g. "a
> factual error is a statement in the model output that is false about the image; omissions are not counted">.
> Punctuation rule: <your rule from section 6 question 4>. Telugu answers checked by: <name, if different>.

| # | Image | Factual errors (count) | Notes |
|---|---|---|---|
| 1 | img01-street-car-plate.jpg | | |
| 2 | img02-motorcycle-rear-plate.webp | | |
| 3 | img03-bus-stop-people.jpg | | |
| 4 | img04-weapon-exhibits.jpg | | |
| 5 | img05-seized-packets.png | | |
| 6 | img06-seizure-memo-document.jpg | | |
| 7 | img07-sms-screenshot.png | | |
| 8 | img08-police-station-signboard.webp | | |
| 9 | img09-road-accident-scene.jpg | | |
| 10 | img10-liquor-seizure.jpg | | |

Ground-truth decisions: (1) img06 plates: … (2) img09 "2": … (3) separators: … (5) img09 headlight: …

Reviewer: <Full Name>  Date: <YYYY-MM-DD>  Total factual errors: <n>
```

## 8. Pass criteria

- All 10 rows are filled by a person who looked at every photo.
- **Total factual errors = 0.** One or more errors means the test fails. Report it to the operator; it stays a
  release blocker. Do not argue an error away to reach 0.
- The ground-truth questions in section 6 are answered.
- The review file contains no "NON-HUMAN" banner and no agent signature.

## 9. How the result closes the item

| | |
|---|---|
| File | Option A: the fresh export `docs/reviews/kavach-image-review-<YYYY-MM-DD>.md` with the reviewer section filled. Option B: `docs/reviews/kavach-image-review-2026-12-05.md` with its "Reviewer findings" section **replaced** by the human one, including the NON-HUMAN banner and the agent footer. |
| Check | `docs/spec/ap-kavach/pipeline/checks/p14.sh` criterion **P14-X3**. It takes the **last** file listed by `ls -1 docs/reviews/kavach-image-review-*.md` (alphabetical order), and requires a line matching `Reviewer: *[^_ ][^ ]` and a line matching `Total factual errors: *0([^0-9]|$)`. |
| Footer format | One line, exactly: `Reviewer: <Full Name>  Date: <YYYY-MM-DD>  Total factual errors: 0` |
| Blocker | **RB-P14** (manifest `release_blockers`): "IMAGES10 review was an operator-authorised NON-HUMAN agent review … human re-review required". Also the image item in done report §8 item 3. |
| Who records closure | The operator, at the P14 human gate, in the RB-P14 closure note. |

Things to watch:
- **The machine check cannot tell a human from an agent.** The existing agent file already passes P14-X3's machine
  part. The human gate must confirm that the latest file is the human one.
- The human file must **sort last** alphabetically. A date-only name later than `2026-12-05` does. Do not add a
  suffix such as `kavach-image-review-2026-12-05-human.md`: "-" sorts before ".", so that file would sort **before**
  the agent file and P14-X3 would read the agent file.

## 10. What to send back

1. The signed review file (or the changed lines, if the reviewer has no repository access; the operator commits them).
2. The answers to the ground-truth questions in section 6.
3. If any error was found: the image, the false statement and what the photo actually shows.
4. The reviewer's name, designation and date, for the RB-P14 closure note.
