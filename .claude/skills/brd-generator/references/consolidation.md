# Consolidation mode — the latest effective BRD for a subject

Requirements rarely arrive in one document. They come as an original BRD, a revised BRD, review
comments, an infographic, a meeting ruling, an email, a decision ledger answer. Each later piece may
contradict an earlier one. Consolidation turns that pile into **one current document per subject**,
the **Consolidated BRD**, which downstream skills (`brd-coverage`, `test-case-generator`,
`service-completeness`, `gap-analysis`, `lld-generator`) take as their input.

The rule the owner set:

> **For the same subject and scope, the most recent requirement wins.** An older requirement stays
> in force until a newer one actually contradicts it, narrows it, or withdraws it.

Everything below puts that rule into practice and deals with the cases where it is ambiguous.

---

## 0. What consolidation is not

| It is NOT | Why it matters |
|---|---|
| Invention | Mode A (from a paragraph) expands an idea. Consolidation **only records what a source says.** If no source covers a section, the section says `No source requirement`. It does not fill the gap with plausible content. Gaps are listed in §C.4 as SOURCE-GAP items. |
| A code reconstruction | "The code wins" applies to *as-built* BRDs. A consolidated BRD states **what is required**. Where the code differs, that is a finding for `brd-coverage`, not an edit to the requirement. |
| A summary | Every requirement line survives with its exact condition, outcome and figures. Consolidation merges and supersedes. It never paraphrases a number away. |
| Deletion | Superseded requirements stay in the record, marked `SUPERSEDED`, so any coverage report or test written against the old wording can still be traced. |

---

## 1. Invocation

```
/brd-generator consolidate <subject>                 # full build (first time) or full rebuild
/brd-generator consolidate <subject> --add <path>... # incremental: fold new source(s) into the existing version
/brd-generator consolidate <subject> --status        # staleness report only, writes nothing
/brd-generator consolidate <subject> --as-of YYYY-MM-DD  # historical view: ignore sources effective after the date
```

`<subject>` can be a service key, a business service name, a BRD ID, an FR ID or a topic such as
"LoI issuance". It resolves to a **subject slug**, which becomes the output folder name.

---

## 2. Outputs (one folder per subject)

```
docs/requirements/consolidated/<subject-slug>/
  BRD-CONSOLIDATED.md     the document other skills consume
  source-ledger.yaml      every source considered: included or excluded, and why; dated; hashed
  claims.yaml             AUTHORED: every atomic requirement claim (the extraction)
  resolution.yaml         GENERATED: stable requirement ids and each claim's status
  CHANGELOG.md            one entry per consolidation version: what was added, superseded, withdrawn or reopened
```

**Who does what.** The model does the judgement work: finding sources, triaging them, dating them
and extracting claims into `claims.yaml`. Everything after that is mechanical and done by
`node scripts/brd/consolidate.mjs <subject-slug>`: resolution by rules R1–R9, stable IDs, rendering
`BRD-CONSOLIDATED.md`, and the §8 mechanical checks. Never resolve conflicts by hand in the
document. With hundreds of claims, hand resolution cannot be reproduced, and §10 requires a rebuild
to reproduce the result (the script's output is byte-identical across runs; this was checked in the
first trial).

`source-ledger.yaml` shape (`scripts/brd/consolidation-status.mjs` reads `path` and `sha256`; do
not rename them):

```yaml
subject: promoter_registration
consolidation_version: "1.3"
as_of: 2026-09-22
sources:
  - id: S07
    path: docs/requirements/inbox/2026-09-06__ruling__promoter_registration__fee.md  # repo-relative
    sha256: 9f2c…                        # sha256 of the file as extracted
    triage: IN                           # IN | OUT-SCOPE | OUT-DERIVED | OUT-DUPLICATE | OUT-UNREADABLE
    reason: "Owner ruling on the registration fee"
    channel: ruling
    effective_date: 2026-09-06
    date_basis: in-document              # declared | in-document | inbox-name | ledger-field | cited-by | git-first-add
    window: null                         # optional {lo, hi}: narrows a month-only date (see §4)
    sequence: 1                          # optional; order within the same date
    override: null                       # a user-declared date or order, with who declared it and when
```

`BRD-CONSOLIDATED.md` is generated from `claims.yaml` plus `source-ledger.yaml`. **Never hand-edit
it.** To correct it, add a source (a ruling file in the inbox) or record a manual override in
`source-ledger.yaml`, then re-run the consolidation.

A `.docx` is produced only when the user asks for one. Markdown is the machine-consumed form.

---

## 3. Phase 1 — Discover the sources (hard gate)

The goal is **every document that states a requirement about this subject**, not only the one that
has "BRD" in its name.

### 3.1 Search

1. **Registry and naming.** Search for BRD families, service keys, FR prefixes and file names that
   match the subject and its synonyms, including old names and codes.
2. **Content.** Grep document bodies for the subject's key terms: the service name, service key, FR
   IDs, distinctive nouns such as "Stage 2B" or "bank guarantee", and role names specific to the
   subject.
3. **The intake inbox**, `docs/requirements/inbox/`. See §3.3.
4. **Non-text sources.** Check `.docx`, `.xlsx`, `.pdf` and image files in the same folders. These
   are where revised BRDs and infographics usually land.
5. **Cross-cutting sources.** Platform BRDs (auth, fees, notifications, documents and so on) govern
   every service. Include only the sections that name this subject, or that set a rule the subject
   visibly depends on. Reference the rest; do not copy it.

Project-specific locations, precedence notes and exclusions live in a project reference,
`references/<project>-sources.md`, created from `references/project-sources.template.md` when the
skill is installed into a repo. It is never overwritten by a skill re-sync.

### 3.2 Triage every candidate

Every candidate gets a ledger row, whether it is included or excluded. An excluded source is
recorded with a reason, never silently dropped:

| Reason code | Meaning |
|---|---|
| `IN` | States at least one requirement about this subject |
| `OUT-SCOPE` | Is about a different service, variant or category, even if it shares words |
| `OUT-DERIVED` | Was generated *from* the system or *from* other sources: an agent-written gap review, a register built from the DB, an as-built annex. Such a file restates requirements; it does not originate them. **Mine its citations** to find the originating sources instead. |
| `OUT-DUPLICATE` | Byte-identical, or a format twin (`.md` rendered from a `.docx`). Keep one; record which one. |
| `OUT-UNREADABLE` | Could not be read. Name the tool that failed. This blocks a "complete" claim (§8). |
| `KNOWN-MISSING` | A source that another source cites but that cannot be found (for example "Minutes of Meeting" cited by a revised BRD). Record it, so the document says what was not read. |

Sources outside the repo that are excluded get `external: "<where>"` in place of `path`. Included
sources must be copied into the inbox first, so they have a repo path and a hash.

**Ambiguity rule (CLAUDE.md golden rule 8).** If the subject maps to more than one service, variant
or BRD family, ask the user with `AskUserQuestion` before extracting anything. Also ask when a
source's relevance is a judgement call.

**Ask for sources that are not in the repo.** Before extracting, ask the user once:
*"Are there requirement inputs for <subject> that are not in the repo, such as email, WhatsApp,
meeting notes or files in Downloads?"* Anything they supply goes into the inbox first (§3.3), so the
next run finds it.

### 3.3 The inbox convention (for incoming material)

New inputs are saved as:

```
docs/requirements/inbox/YYYY-MM-DD__<channel>__<subject-slug>__<short-name>.<ext>
```

- `YYYY-MM-DD` is the **date the requirement was issued or communicated**, not the date the file was
  saved. It is the strongest date evidence available after an explicit date inside the document.
- `<channel>` is one of `brd`, `brd-revision`, `review-comment`, `infographic`, `ruling`,
  `meeting-minutes`, `email`, `sop`, `notification`, `workflow-map`, `sheet`.
- If a ruling was given verbally or in chat, write it down as
  `YYYY-MM-DD__ruling__<slug>__<name>.md`, with who gave it and the exact words. An unrecorded ruling
  is not a source.

### 3.4 Reading each format

| Format | How to read it | Locator form used in claims |
|---|---|---|
| `.md`, `.txt` | Read directly | `§<heading>` or `L<line>` |
| `.docx` | `textutil -convert txt -stdout <file>` (macOS), or `python-docx` for tables. Pandoc may not be installed. **textutil silently drops embedded images.** Always also run `unzip -j <file> 'word/media/*' -d <dir>` and read every image. A large `.docx` with little text is mostly screenshots. | `§<heading>` / `table <n> row <r>` / `image <n>` |
| `.xlsx` | `openpyxl`, or the `xlsx` skill. Read **every sheet**, including hidden ones, and record the sheet names. | `<sheet>!<cell or row>` |
| `.pdf` | The Read tool with `pages` | `p<page>` |
| image / infographic | The Read tool (vision). Transcribe **every** label, arrow and number before extracting claims. | `panel <n>` or `box "<label>"` |
| `decisions.yaml`-style ledgers | Parse the YAML. Only rows with `status: answered` are sources, and only the `answer` field. `assumption` is **not** a requirement. | `<ledger>#<id>` |

Claims read from images and scanned PDFs get `extraction: vision`. See rule R8.

---

## 4. Phase 2 — Date every source

The rule "most recent wins" only works if each source has a trustworthy **effective date**. Use the
first basis that applies, and record which one was used:

| Priority | `date_basis` | Evidence |
|---|---|---|
| 1 | `declared` | The user stated the date or order in `source-ledger.yaml` under `override` |
| 2 | `in-document` | An issue date, letter date, version table row, "Revised on" line or ruling date inside the document. For a version table, use the **latest row's** date. |
| 3 | `inbox-name` | The `YYYY-MM-DD` prefix of an inbox file |
| 4 | `ledger-field` | `answered_on`, or an equivalent field in a decision ledger |
| 5 | `cited-by` | The source is undated, but a dated document analyses or cites it. That gives an upper bound (`window.hi`); the source's own citations may give a lower bound. |
| 6 | `git-first-add` | `git log --diff-filter=A --follow --format=%as -- <path> \| tail -1`. This is when the file entered the repo, which can be later than issue. It is the weakest basis. |

**Month-only dates.** Many owner documents say only "August 2026". Record `effective_date: "2026-08"`.
The resolver treats that as the window 08-01…08-31, which can be narrowed with `window` when other
evidence exists (for example "supplied 2026-09-04 per the gap review" gives `hi: 2026-09-04`).
Claim A beats claim B only when A's window starts after B's window ends. Overlapping windows with
different values are `OPEN`. That is R5 applied to ranges, and it is how the first trial found the
V6-vs-V3.1 ordering question. Never invent a day to make a month-only date sortable.

**One file, several dates.** A decisions sheet holding rulings from different days is several
sources. Give it one ledger row per ruling date, with the same `path`, and a `reason` naming which
rows each ledger entry covers.

**Screenshots carry dates.** A taskbar clock or "Since 21/09/2026" in an embedded screenshot counts
as in-document evidence.

**Never use filesystem mtime.** A copy or a checkout resets it.

**The weak-date rule.** If a conflict between two sources would be decided by a date whose basis is
`git-first-add`, or by two sources with the **same effective date**, do not decide it. Mark the
subject `OPEN` and ask the user which one is later (§6.3).

**Same-day ordering.** When one day produced several sources and the document states an order (for
example "v2.1 supersedes v2.0" or "revised after the review"), record `sequence` within that date.

---

## 5. Phase 3 — Extract atomic claims

Break every included source into **claims**. A claim is one requirement about one subject attribute:

```yaml
- claim_id: C-0142
  source: S07
  locator: "§4.2 table 3 row 5"
  quote: "Processing fee: ₹5,900 inclusive of 18% GST"   # verbatim; translate in `note` if non-English
  subject_key: fee.promoter_registration.amount
  scope: { service: promoter_registration, variant: "*", applicant_category: "*" }
  kind: SET            # SET | ADD | REMOVE | CONDITION | DIRECTIVE-QUESTION
  value: { amount_inr: 5900, gst_included: true }
  extraction: text     # text | table | vision
  effective_date: 2026-09-06
```

**`value` is a meaning token, not a quotation.** Sources restate the same requirement in different
words. Give restatements that mean the same thing the same `value`: the later wording wins, and the
earlier claims are listed as corroborating, not as superseded. Give a different `value` only when
the meaning differs. Otherwise the supersession register fills with noise that looks like changed
requirements. When `value` is omitted, the `text` itself is the token, which suits single-source
claims.

Optional claim fields: `fr` (the functional requirement it belongs to), `type`
(`BR` default, `AC`, `EC`, `FH`, `UI`, `NFR`, `NOTE`), `extraction: vision`, `depends_on: [keys]`
for R9, and `question` (the wording put to the user if the claim ends up `OPEN`).

### 5.1 Subject keys

A subject key names the attribute, not the sentence: `<area>.<object>.<attribute>`.

- Areas: `scope`, `role`, `workflow`, `sla`, `fee`, `doc` (required documents), `field` (form
  fields and validation), `rule` (business rules), `output` (letters and certificates), `notify`,
  `report`, `integration`, `nfr`, `ui`, `data`.
- Examples: `workflow.clu.stage_sequence`, `sla.layout.working_days`, `role.loi.approver`,
  `doc.required.ownership_proof`, `field.applicant.aadhaar.validation`, `notify.loi_issued.channels`.

Keys are reused across sources. **Before minting a new key, check `claims.yaml` for an existing key
with the same meaning.** Two keys for one attribute hide a conflict. When in doubt, search the
existing keys for the object name.

### 5.2 Claim kinds

| Kind | Meaning | Resolution behaviour |
|---|---|---|
| `SET` | The attribute has this value | Competes with other `SET` claims on the same key and scope |
| `ADD` | A list item: a document, a field, a step, a notification | Accumulates with other `ADD` claims; cancelled only by a later `REMOVE` for the same item |
| `REMOVE` | Explicit withdrawal: "drop", "no longer required", "delete the step" | Supersedes earlier `SET` or `ADD` claims for the item |
| `CONDITION` | Narrows when an existing rule applies: "only for plots > 500 sq yd" | Refines the matching claim, which stays in force outside the condition |
| `DIRECTIVE-QUESTION` | A review comment that asks, suggests or queries rather than directs | **Not a requirement.** It goes to the Pending Suggestions list (§C.3) until a later source answers it |

Test for a directive: does it tell the system what to *be* or *do* ("must", "shall", "change X to
Y", "remove", "add")? "Should we…?", "consider…" and "why is…?" are questions.

### 5.3 Scope

Scope decides whether two claims compete at all. Record the service, the variant (`_to_be` or
as-is), the applicant category, the authority and the stage whenever the source states them. **A
newer claim overrides an older one only if its scope covers the older claim's scope.** "Promoters in
GMADA pay X" does not override "all promoters pay Y" everywhere. It creates a GMADA-scoped exception,
and the general rule stays for the rest.

---

## 6. Phase 4 — Resolve

Group the claims by `subject_key`, then apply the rules in order.

| # | Rule | Result |
|---|---|---|
| R1 | Non-conflicting claims accumulate | All `ACTIVE` |
| R2 | Conflicting `SET` claims, same key, covering scope: **latest effective date wins** | Winner `ACTIVE`; each loser `SUPERSEDED` with `superseded_by` set |
| R3 | **Silence is not withdrawal.** A later source that does not mention a requirement does not remove it. | The older claim stays `ACTIVE`, tagged `carried-forward` |
| R3a | Exception: a source that **explicitly declares itself a complete replacement** ("supersedes v1 in full", "this document replaces…") | Claims found only in the replaced source become `DROPPED-BY-REPLACEMENT` and are listed for confirmation in the CHANGELOG. They are not silently erased. |
| R4 | A partial override changes only what it states | Claims on sibling keys of the same object are untouched |
| R5 | Same effective date, or a weak date basis (§4), and the claims conflict | `OPEN`, ask the user |
| R6 | **Legal-source guard.** A claim from a statute, government notification, gazetted rate, RTS notification or delegation order is **not** overridden by a later *business* document (BRD, review, infographic). | `OPEN (LEGAL)`: both values shown, owner decides. A later *legal* source does override an earlier legal one. |
| R7 | `DIRECTIVE-QUESTION` claims never win | Listed in §C.3. When a later source answers the question, that answer is the claim. |
| R8 | A `vision`-extracted claim overrides a `text` claim | Applied, and flagged `VERIFY-READING` in the CHANGELOG, quoting both, so a human can confirm the image was read correctly |
| R9 | **Cascade check.** After a key changes, find every other claim whose quote or value depends on the old value (SLA sums, fee totals, a role named in a later step, a stage number) | Each dependant is marked `STALE-DEPENDENCY` in §C.2 until a source restates it or the user confirms it |

Rule R6 exists because stakeholders routinely say the legal instrument outranks their own documents.
Owner-set precedence that differs from pure recency (for example "workflow maps beat BRD prose")
belongs in the project reference. Apply it as R6-style guards. Do not let it override the recency
rule silently.

### 6.1 The requirement ID contract (stable across versions)

Every resolved requirement in the Consolidated BRD has an ID such as `<SUBJ>-FR-012.AC-03` or
`<SUBJ>-BR-027`.

- **Once assigned, an ID is never renumbered or reused.** A superseding claim keeps the ID of the
  requirement it replaces, and the requirement's `rev` increments.
- Withdrawn requirements keep their ID with status `WITHDRAWN`. They are not deleted, so a coverage
  report or test that cites the ID still resolves.
- Map each requirement to its **source-native IDs** too (the FR numbers the original BRD used), so a
  stakeholder can find it in their own document.

### 6.2 Record the resolution in `claims.yaml`

```yaml
- claim_id: C-0142
  # …fields from §5…
  status: ACTIVE            # ACTIVE | SUPERSEDED | WITHDRAWN | DROPPED-BY-REPLACEMENT | OPEN | OPEN-LEGAL
  supersedes: [C-0031]
  superseded_by: null
  requirement_id: PRM-BR-004
  rev: 2
  flags: []                 # carried-forward | VERIFY-READING | STALE-DEPENDENCY
```

### 6.3 Ask, batched

Collect every `OPEN`, `OPEN-LEGAL`, `DROPPED-BY-REPLACEMENT` and `STALE-DEPENDENCY` item. Put them to
the user in batches of up to four questions with `AskUserQuestion`. Each question quotes both sides
with source and date. Record each answer as a `declared` override in `source-ledger.yaml`, or as a
new ruling file in the inbox, so the next run reproduces the same result. **An answer that exists
only in chat is lost.**

If the user is not available, or the run is autonomous, leave the items `OPEN`. The Consolidated BRD
is then usable, but those requirement IDs carry the `OPEN` status and consumers must handle them as
§9 says.

---

## 7. Phase 5 — Write the Consolidated BRD

`BRD-CONSOLIDATED.md` uses the same section structure as Mode A (§1–§16 of SKILL.md, or the
project's BRD template if one exists), with these differences:

### 7.1 Front matter (mandatory)

```markdown
# <Subject> — Consolidated BRD

| | |
|---|---|
| Consolidation version | 1.3 |
| As of | 2026-09-22 (latest source effective date: 2026-09-18) |
| Sources included / considered | 9 / 23 (see source-ledger.yaml) |
| Requirements | 148 ACTIVE · 17 SUPERSEDED · 3 WITHDRAWN |
| Open items | 2 OPEN · 1 OPEN-LEGAL · 0 STALE-DEPENDENCY |
| Unreadable sources | 0 |
| Fit for development | YES, except the IDs listed in §C.1 |
```

"Fit for development" is `NO` when any source is `OUT-UNREADABLE`, or when more than 10% of the
active requirements are `OPEN`. State the reason.

### 7.2 Provenance on every requirement line

```markdown
**AC-03** — The LoI is generated automatically when the Competent Authority approves the layout; no separate application.
  ‹S07 §2.3 · 2026-09-08› · supersedes ‹S02 §5.1 · 2026-07-14: "LoI applied for with the layout"› · rev 2
```

The provenance line is what makes the document auditable. A requirement without it is a defect in
the consolidation.

### 7.3 Sections with no source

Write `No source requirement` and add a SOURCE-GAP row in §C.4. Do not invent content. The one
exception: structural cross-references (the traceability matrix, the glossary) may be derived from
the requirements that are present.

### 7.4 The consolidation appendix (§C)

| Section | Content |
|---|---|
| §C.1 Open items | Every `OPEN` and `OPEN-LEGAL` requirement: both candidate values, sources, dates, the question put to the user |
| §C.2 Stale dependencies | R9 results |
| §C.3 Pending suggestions | `DIRECTIVE-QUESTION` claims awaiting an answer |
| §C.4 Source gaps | Sections or attributes no source addresses |
| §C.5 Supersession register | Every `SUPERSEDED`, `WITHDRAWN` and `DROPPED-BY-REPLACEMENT` claim: old value → new value, sources, dates. Coverage and test authors check this first when an old test starts failing. |
| §C.6 Source list | The `IN` sources, in effective-date order, with channel and `date_basis` |

---

## 8. Phase 6 — Verify before claiming done

`node scripts/brd/consolidate.mjs <slug> --check` runs the mechanical checks and prints five
requirements, picked reproducibly, for the manual spot check. Then generate with
`--version X.Y --note "…"`. Run every check. A failure blocks the "done" claim; state which check failed.

```
□ Every source-ledger path exists on disk (golden rule 7: names in docs match files on disk)
□ Every source's sha256 in the ledger matches the file (so --status can detect later edits)
□ Every IN source produced ≥1 claim, or carries a note explaining why it produced none
□ Every ACTIVE claim appears in BRD-CONSOLIDATED.md under its requirement_id, with provenance
□ No requirement_id from the previous version has disappeared (withdrawn ones remain with status)
□ Each SUPERSEDED claim's superseded_by points at a claim with a later effective date or a declared override
□ Spot check: re-read 5 random ACTIVE claims against the source quote. Report "5/5 match" or the mismatches.
□ No UNREADABLE source, or the front matter says "Fit for development: NO"
```

Report measured counts only: *"extracted 212 claims from 9 sources; spot-checked 5, 5 matched"*. Do
not write "all requirements captured". Consolidation is an extraction, and extractions miss things;
the counts and the spot check are the evidence.

---

## 9. Contract for downstream skills

Any skill that consumes requirements for a subject:

1. **Looks for `docs/requirements/consolidated/<subject-slug>/BRD-CONSOLIDATED.md` first.** If it
   exists, it is the input. Raw BRDs are used only when no consolidated BRD exists, and the report
   then says so.
2. **Runs the staleness check** before starting:
   `node scripts/brd/consolidation-status.mjs <subject-slug>`. If it reports `STALE` (a new inbox
   file for the subject, or a changed hash on a ledger source), the consumer says so in its report
   header, and recommends `/brd-generator consolidate <subject> --add …` before trusting the result.
3. **Treats statuses as follows:**
   - `ACTIVE` counts in coverage denominators and gets tests.
   - `SUPERSEDED`, `WITHDRAWN` and `DROPPED-BY-REPLACEMENT` are excluded from denominators. An
     implementation or test that still matches a **superseded** value is a finding: the system
     follows the old requirement.
   - `OPEN` and `OPEN-LEGAL` are excluded from denominators and reported separately as "blocked on
     decision". A test must not pick a side.
4. **Cites requirement IDs** (`PRM-BR-004 rev 2`), so a later consolidation can show which findings
   its changes affect.

---

## 10. Incremental runs (`--add`)

1. Add the new source(s) to the ledger: triage, date, hash.
2. Extract claims from the new source(s) only.
3. Re-resolve only the subject keys the new claims touch, plus their R9 dependants.
4. Bump the version: **minor** for additions or supersessions, **major** when a source declared full
   replacement (R3a) or more than 20% of the requirement IDs changed status.
5. Append to `CHANGELOG.md`: the new sources, and for each affected requirement ID its old state →
   new state, with a one-line reason.
6. Re-run the §8 checks over the whole document, not only the delta.

A full rebuild (no `--add`) must reproduce the previous version's resolutions for unchanged sources.
If it does not, a date or key was assigned inconsistently. Find it before publishing.
