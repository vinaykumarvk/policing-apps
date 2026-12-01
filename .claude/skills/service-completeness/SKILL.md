---
name: service-completeness
description: "Closed-loop completeness certification for a service or feature. Resolves the requirement documents for a named service, consolidates them into the single latest-effective BRD (brd-generator consolidate) before anything else, audits BRD coverage against that, inventories and generates the missing executable tests (API/DB unit and integration tests plus browser E2E), runs them, triages and repairs gaps and bugs, re-audits until the open-item count converges, then runs a final security/performance/UX review and publishes a measured Completeness Index with a CERTIFIED / CONDITIONAL / NOT-COMPLETE verdict. Use when the user asks whether a service is 'complete', 'done from all angles', 'fully delivered', 'ready', or asks to close the gaps on a service or feature end-to-end."
argument-hint: "<service-name | feature-description | BRD path> [--rounds N] [--scope api|ui|full] [--no-fix] [--qa-doc] [resume]"
user_invocable: true
allowed-tools: Read Write Edit Bash Glob Grep Skill Task AskUserQuestion
---

# Service Completeness — closed-loop certification

Answer one question, with arithmetic rather than opinion:

> **Is everything the requirements asked for actually built, actually tested, actually passing, and clean under security / performance / UX review — for this service?**

The skill drives the loop the user described: **audit → generate the missing tests → run them → triage → fix → re-audit → converge → final review → verdict.** It does not invent a new review method; it *sequences* the skills that already exist and holds each one to the project's evidence rules.

If a repository-scoped project skill (for example a `<project>-*` skill committed in that repo's `.claude/skills/`) covers commands, ports, test tiers, report locations or thresholds named here, its rules override the generic guidance in this file.

## The honest framing of "99% confidence"

This skill never reports a feeling. It reports a **Completeness Index** computed from counted quantities with the numerator and denominator printed next to it, subject to hard caps. A run reaches ≥99 only when every in-scope requirement is implemented, ≥97% of them have an executed passing test, zero in-scope tests skipped, zero open P0/P1 findings, and every applicable cross-cutting gate passed. Anything less is capped, and the cap is named in the report. See `references/scoring.md` for the arithmetic — **do not restate a score without showing its components.**

## What this skill does NOT own

| Concern | Owner |
|---|---|
| Which requirements are current (merging BRD revisions, reviews, rulings, supersessions) | `brd-generator` Mode B (`consolidate`) |
| How to audit a BRD line-by-line | `brd-coverage` |
| What counts as test evidence, which suite to run, the silent-skip trap | `verification-doctrine` (and the project's `<project>-validation-and-qa` skill if it has one) |
| Which gates/hooks/approvals a change must pass, migration policy | `vibe-coding-guardrails` + the project's change-control skill |
| Symptom → cause triage for a failing thing | `debugging-playbook` (project variant wins) |
| Where the report lives and how it is named | The project's docs-of-record rules; defaults below |
| Domain vocabulary | The project's domain-reference skill |
| Building something that does not exist yet | `feature-life-cycle` |

This skill is the **conductor and the scorekeeper**. When a sub-skill's rules conflict with a line here, the sub-skill wins on its own ground; this skill wins on sequencing, the ledger, and the verdict.

---

## Invocation

```
/service-completeness "Change of Ownership"
/service-completeness "the invoice approval and issuance flow"
/service-completeness docs/requirements/domain/BRD-<id>-<subject>.md
/service-completeness "Refunds" --rounds 2 --scope api
/service-completeness "Change of Ownership" resume
```

| Argument | Meaning | Default |
|---|---|---|
| positional | Service name, service key, free-text feature description, or a BRD/spec path | required |
| `--rounds N` | Maximum repair rounds before escalation | `4` |
| `--scope api\|ui\|full` | Restrict the audit + test surface | `full` |
| `--no-fix` | Audit, generate tests, run them, report — never edit product code | off |
| `--qa-doc` | Also emit the human QA test-case document via `test-case-generator` | off |
| `resume` | Continue from the run ledger instead of starting round 0 | off |

**No argument:** ask the user which service or feature, using `AskUserQuestion` with the top candidates from the project's requirement register (or `ls docs/requirements/`). Do not guess.

---

## Autonomy

Once started, **phase boundaries are not stop conditions.** "Finished the audit — shall I continue?" is a process bug (the pipeline's autonomy rule). Proceed through every phase until either the verdict is published or an Escalation Contract trigger fires. Report progress as you go; do not ask permission to continue.

The two exceptions, which are *not* boundaries but real triggers, are in the Escalation Contract at the bottom.

---

## Run artifacts

| Artifact | Path | Nature |
|---|---|---|
| Working ledger (machine-readable, the source of truth for the score) | `reports/completeness/<slug>/ledger.json` | working artifact |
| Per-round notes, raw test output, command transcripts | `reports/completeness/<slug>/round-NN/` | working artifact |
| **Report of record** | `docs/reviews/completeness-<slug>-<YYYY-MM-DD>.md` | doc of record |
| Machine-readable evidence beside it | `docs/reviews/completeness-<slug>-<YYYY-MM-DD>.json` | doc of record |

`reports/` is for working artifacts and `docs/reviews/` for docs of record. If the project's docs skill names different locations, those win. The date in the filename is the day the evidence was gathered.

`<slug>` = lowercase-hyphenated service key or feature name (e.g. `change-of-ownership`, `invoice-issuance`).

---

## Phase 0 — Resolve scope (hard gate)

**Nothing else runs until the scope card exists.** Guessing which BRD a service maps to is how a whole run certifies the wrong thing.

### 0.1 Resolve the service

```bash
# Service key + BRD family from the project's requirement register, if it has one
grep -n -i -B4 -A2 "<search-term>" docs/requirements/*REGISTER* 2>/dev/null

# Service / feature configuration on disk
ls -d <config-dir>/*<term>* 2>/dev/null

# What is actually live. When configuration is published into a database or a control plane,
# the live version is authoritative over the file on disk — read it (the project skill names the query).
```

### 0.2 Consolidate the requirements (always, before anything reads a BRD)

A service's requirements are rarely in one file: an original BRD, revised BRDs, review comments, owner rulings, decision-ledger rows, sheets and inbox drops each move them. Auditing against any one of those certifies a requirement set nobody holds any more. So the **only** requirement input this skill audits is the Consolidated BRD produced by `brd-generator` Mode B. This step runs on every invocation, including when the positional argument is a BRD path — that path is then one source for the consolidation, not the audit input.

1. **Derive the subject slug** from the service resolved in 0.1 (the same slug `docs/requirements/consolidated/` uses; `ls docs/requirements/consolidated/` first and reuse an existing directory rather than coining a near-duplicate).
2. **Check freshness:**
   ```bash
   node scripts/brd/consolidation-status.mjs <subject-slug>   # CURRENT (0) | STALE (1) | MISSING (2)
   ```
3. **Act on the result:**

   | Status | Action |
   |---|---|
   | `MISSING` | `/brd-generator consolidate <subject>` — full build |
   | `STALE` | `/brd-generator consolidate <subject> --add <each new inbox file / changed source it printed>` |
   | `CURRENT` | Use the existing `BRD-CONSOLIDATED.md` as-is |

   Follow `brd-generator`'s own rules while it runs (read `references/consolidation.md` in full, never resolve conflicts by hand, `scripts/brd/consolidate.mjs` does the resolution). Its source-discovery step replaces the raw `ls docs/requirements/…` sweep this phase used to do.
4. **Re-run the status check.** It must print `CURRENT` before Phase 1 starts. Quote the output in the scope card.
5. **Open decisions do not block the run.** Under this skill's autonomy, consolidation leaves `OPEN` / `OPEN-LEGAL` / `STALE-DEPENDENCY` items unresolved rather than stopping — they flow into the ledger as "blocked on decision" (Phase 1). Only an ambiguous *subject* (which service is this?) goes to `AskUserQuestion`, per 0.4.
6. **Zero sources** — consolidation finds no requirement document for the subject: that is the 0.4 zero-documents case. Stop.

Then resolve the design artefacts the consolidation does not own:

```bash
ls docs/spec/*<slug>*/ 2>/dev/null                    # requirements slices, manifests, gap analyses
ls docs/lld/ docs/architecture/lld/ 2>/dev/null | grep -i <fr-prefix>   # per-FR LLDs + test specs
ls docs/contracts/                                    # contracts package
```

### 0.3 Resolve the code and test surfaces

Name, with `file:line`, where this service lives: API routes, service module(s), migrations, each user-facing surface, workflow or service configuration — and every existing test that touches them. The test inventory here is what stops Phase 2 from regenerating tests that already exist.

### 0.4 The ambiguity rule

If the input maps to **more than one** service key, BRD, or UI surface — including as-is vs to-be variants — **ask with `AskUserQuestion`**. Never silently pick the first match. A past pilot shipped a bug because a BRD silently assumed one of two plausible surfaces.

If the input maps to **zero** documents: say so plainly, offer the nearest candidates, and stop. A completeness audit with no requirement source is not a completeness audit.

### 0.5 Schema claims

Any statement in any artifact of this run about a table, column, enum, or constraint requires a live read **in this session**:

```bash
psql "$DATABASE_URL" -c "\d <table>"
```

If the DB is unreachable, tag the claim `UNVERIFIED — schema not reachable for <table>`. An UNVERIFIED claim caps the index at 95.

### 0.6 Output: the Scope Card

```markdown
## Scope Card — <service>
- Service key(s):            <key> (published version <n>, status <status>)
- Consolidated BRD:          docs/requirements/consolidated/<subject-slug>/BRD-CONSOLIDATED.md (version <n>, <N> FRs)
- Consolidation status:      CURRENT (quoted from consolidation-status.mjs) — built/updated this run: yes|no
- Requirement statuses:      <N> ACTIVE · <N> OPEN · <N> OPEN-LEGAL · <N> STALE-DEPENDENCY · <N> SUPERSEDED/WITHDRAWN
- Sources consolidated:      <N> IN (<list or "see source-ledger.yaml">)
- LLD(s):                    <paths or "none — brownfield, no per-FR LLD">
- Contracts:                 <paths>
- API surface:               <files>
- User-facing surfaces:      <per app: files or "none">
- Migrations:                <range>
- Existing tests:            <N api, N frontend unit, N e2e — listed by path>
- Explicitly OUT of scope:   <items + who excluded them>
- Ambiguities resolved:      <question → user's answer>
```

The scope is **frozen** for the run. Widening it mid-run means a new scope card entry with a reason, not a silent expansion.

---

## Phase 1 — Requirement ledger + baseline audit

Invoke `brd-coverage` against the Consolidated BRD from 0.2 — never a raw BRD:

```
/brd-coverage docs/requirements/consolidated/<subject-slug>/BRD-CONSOLIDATED.md full
```

Ledger item ids are the consolidated requirement IDs with their revision (`PRM-BR-004 rev 2`), so a later consolidation can show which findings its changes touch. Each item carries its consolidation status in `req_status`, handled per `brd-generator`'s downstream contract (`references/consolidation.md` §9):

| `req_status` | In the ledger |
|---|---|
| `ACTIVE` | In scope: counts in every denominator, gets tests |
| `OPEN`, `OPEN-LEGAL` | Recorded, excluded from denominators, reported as **blocked on decision**. No test picks a side |
| `STALE-DEPENDENCY` | In scope, flagged — its value may follow an overridden upstream; test it but name the flag in the report |
| `SUPERSEDED`, `WITHDRAWN`, `DROPPED-BY-REPLACEMENT` | Excluded from denominators — but code or a test that still matches a **superseded** value is a `BUG` finding: the system follows the old requirement |

Then flatten its traceability matrix into `ledger.json`. **The ledger — not prose, not memory — is what the score is computed from.**

```json
{
  "run": { "slug": "...", "started": "YYYY-MM-DD", "round": 0, "scope_card": "..." },
  "items": [{
    "id": "PRM-BR-004 rev 2",
    "text": "...",
    "req_status": "ACTIVE|OPEN|OPEN-LEGAL|STALE-DEPENDENCY|SUPERSEDED|WITHDRAWN|DROPPED-BY-REPLACEMENT",
    "type": "AC|BR|EC|FH|NFR",
    "priority": "P0|P1|P2",
    "impl": { "verdict": "DONE|PARTIAL|STUB|SKELETON|NOT_FOUND|EXCLUDED",
              "evidence": ["<api>/src/x.ts:120"], "confidence": "CONFIRMED|INFERRED" },
    "test": { "verdict": "PASSING|FAILING|EXISTS_UNRUN|SKIPPED|NONE",
              "refs": ["<api>/src/x.test.ts:44"], "last_run": "round-01" },
    "gap":  { "category": "A|B|C|D|E|F", "size": "XS|S|M|L|XL", "fix": "...", "status": "open|fixed|escalated|excluded" }
  }],
  "findings": [], "rounds": [], "exclusions": []
}
```

Carry over `brd-coverage`'s SKELETON category verbatim — a component that imports the right hooks and renders nothing is the failure mode this whole loop exists to catch, and it is invisible to every pattern-based check.

---

## Phase 2 — Test design and generation

**Inventory before you generate.** For every ledger item with `test.verdict = NONE`, search the existing suites three ways (requirement keywords, entity/route/column names, related concepts) before concluding no test exists. Regenerating a test that already exists wastes a round and pollutes the suite.

Then, for genuinely uncovered items, write **executable** tests — the test lives in the suite, not in a document. Map each requirement shape to a file and a runner; the project's test-recipes reference names the real paths:

| Requirement shape | Where the test goes | Runner |
|---|---|---|
| API contract, authz, validation, error code | `<api>/src/<area>.test.ts` | unit tier |
| DB state, transitions, integrity, migrations | `<api>/src/<area>.integration.test.ts` | DB tier |
| Workflow routing / state sequence | `<api>/src/workflow.*.integration.test.ts` | DB tier |
| User journey | `e2e/tests/<feature>.spec.ts` | browser E2E (Playwright or equivalent) |
| Accessibility on a new surface | extend the a11y smoke spec | browser E2E + axe |
| Pure frontend logic / source-analysis | `<app>/src/*.test.ts` | unit (node env) |

**Three pillars, per `test-case-generator`:** business logic (happy, negative, boundary, state transition, permission, cross-feature), data integrity (referential, uniqueness, atomicity, concurrency, audit completeness, numeric precision), and UI/E2E (render, form interaction, validation, empty/error/loading, responsive, a11y, i18n). Every FR gets at least a happy path and one negative/boundary case — including read-only screens, whose edge cases are empty state, zero-result filter, drill-down consistency, and large-dataset pagination.

**The oracle rule.** Write the assertion from the requirement text, never from what the code currently does. A test that encodes current behaviour proves nothing about completeness. Where the requirement is too vague to yield an assertion, do **not** invent one — raise it as `SPEC-AMBIGUITY` in Phase 4.

`--qa-doc` additionally produces the human-readable QA document through `test-case-generator`; the executable suite is the deliverable either way. `acceptance-test-generator` is the right source of black-box cases when the requirement has no LLD to lean on.

Project-specific authoring recipes, fixtures, auth state, and the traps that make a new test lie: `references/test-recipes.md` (a template — the project fills it in, or its own validation skill supersedes it).

---

## Phase 3 — Execute

Run the suites that cover the scope. **Green ≠ ran** — DB-backed suites often skip silently when the database is unreachable and still exit 0.

```bash
# Make skips fail loudly (project flag, e.g. RUN_DB_TESTS=true), provision fresh test databases,
# then run, in order:
<api unit + integration suites>
<typecheck with the real compiler for every touched frontend app — a bundler build does NOT type-check>
<frontend unit suites>
<build the apps the E2E config previews, then the a11y suite and the feature's E2E suite>
```

The project's validation skill or `references/test-recipes.md` names the exact commands.

Record for every command: the exact command, the **executed counts** from the summary line (`Tests 312 passed | 41 skipped (353)`), duration, and the artifact path. A round whose evidence is the word "passing" is not a round — redo it.

Re-provision test databases before a full run; carried-over state has measured an order of magnitude more failures than fresh clones on the same code. Full inventory, per-suite commands, ports and the silent-skip trap: the project's validation skill.

---

## Phase 4 — Triage

Every failure and every open gap gets exactly one bucket. The bucket decides the route — this is what stops the loop from "fixing" a test that was right, or from editing requirements to make a test pass.

| Bucket | Meaning | Route |
|---|---|---|
| `BUG` | Code contradicts the requirement | Fix in Phase 5 |
| `MISSING` | Requirement has no implementation at all | Build in Phase 5 (within scope) or escalate if L/XL |
| `SKELETON` | Component exists, has no functional content | Fix in Phase 5 — always P0 |
| `TEST-DEFECT` | Test is wrong: bad selector, wrong fixture, flake, encodes old behaviour | Fix the test, re-run, note it |
| `SPEC-AMBIGUITY` | Requirement admits two readings and they differ materially | **Escalate.** Never resolve by picking one |
| `ENV` | Proxy, auth, port, stale process, unreachable DB | Fix the environment, re-run; never counts as a pass |

Before writing "blocker", "users hit this", or any user-impact claim about a finding, **trace it to a live entry point in this session** — router plus navigation call sites for the SPAs, route registration for the API, an actual caller for SQL. Untraced code is `latent`, not a defect anyone is hitting. Check `git log` on the file too: a commit reading "corrections from driving the route" means a human already walked it, and a "nobody can complete this" finding needs much stronger evidence. Cite the trace or tag the finding `UNVERIFIED — reachability not traced`.

---

## Phase 5 — Repair

One ledger row at a time. Each fix is paired with the test that proves it, and that test is re-run before moving to the next row.

Non-negotiable while repairing:

- **Surface before replace.** Any edit net-removing >50 lines from application source, or touching any file >200 lines, requires a user-visible statement (path, current line count, net deletion, what is being removed, why) and **explicit user approval**. "The audit says so" is not approval. Where the `large_deletion_guard.py` hook is installed it enforces this; the rule tells you why.
- **Catch blocks preserve `error.message`.** No generic `catch { return CODE }`. Where installed, `error_swallow_guard.py` blocks it at write time.
- **DB changes are migration files.** List the migrations directory before naming one — number collisions are silent and expensive. Apply with the project's migrate command.
- **User-facing UI:** follow the project's i18n, mobile-first and accessibility rules; run the project's UI checks (i18n grep, locale parity) before claiming a UI fix is done.
- **A value that is recorded somewhere is read from there, never inferred.** Read stored blobs through the project's accessor helpers, never by guessing a key path.
- **If you weaken a validation, remove a check, or skip an invariant, say so with the trade-off.** Never silently.
- Configuration that is published into a database does not change when the file on disk changes; patch the published row the way the project's change-control skill says.

Under `--no-fix`, skip this phase entirely and let every gap stay open — the verdict will be NOT-COMPLETE or CONDITIONAL, which is the correct answer for an audit-only run.

---

## Phase 6 — Re-audit and convergence

Re-run `node scripts/brd/consolidation-status.mjs <subject-slug>` first. The scope is frozen, so a `STALE` result mid-run does **not** trigger a silent re-consolidation: record it (which source moved) in the round record and the report header, and name the `--add` command as a follow-up. Then re-run `brd-coverage` on the same Consolidated BRD and re-run every suite touched this round plus the ones that cover the repaired items. Update the ledger, append a round record:

```json
{ "round": 2, "open_before": 41, "open_after": 17, "fixed": 22, "new_found": 3,
  "escalated": 2, "commands": ["..."], "executed_counts": "..." }
```

**Convergence rule.** Open items must strictly decrease every round. Two consecutive rounds without a strict decrease, or exhausting `--rounds`, ends the loop and escalates with the remaining list — the loop is not permitted to spin. A round that *discovers* more than it closes is still progress the first time and a signal the second: if round N finds more new items than it fixes, the Phase-1 audit under-scoped, and that is stated in the report rather than absorbed.

Loop back to Phase 3 while items remain open and the budget holds.

---

## Phase 7 — Final review (no-fix)

Only once the loop has converged, because reviewing a moving target wastes the pass:

```
/full-review <scope-target> no-fix
```

`full-review` internally sequences security, quality, UI, and infra passes and dedupes. Add the project's own gates, because it does not know them: the local pre-push gate, bundle budgets, observability and SLO checks, the i18n grep. Read each gate's documented exclusions before "fixing" a hit.

Findings feed back into the ledger. A P0 or P1 buys **exactly one** more repair round; anything beyond that is escalated rather than looped on. P2/P3 are recorded as open items with an owner and a target, never as "deferred — matches existing posture" (that phrasing is banned: if the existing posture has the same bug, it escalates against the existing posture too).

---

## Phase 8 — Score, independent check, verdict

1. Compute the Completeness Index from `ledger.json` per `references/scoring.md`. Print every component with its numerator and denominator.
2. **Independent verification — required before publishing.** Dispatch a fresh-context subagent (`Agent`, `subagent_type: Explore`) that receives *only* the ledger, the scope card, and the report draft — never your reasoning. It re-verifies: (a) every P0 closure, (b) a random sample of 10 `DONE` claims by opening the cited `file:line`, (c) that every quoted executed-count appears in a transcript under `round-NN/`. If any check fails, the index is invalid: reopen those rows and re-run from Phase 4. This is the pipeline's fresh-context gate checker pattern (`quality-gate-checker`), and it exists because orchestrator self-evaluation is a documented failure mode.
3. Publish the verdict.

| Verdict | Criteria |
|---|---|
| `CERTIFIED` | Index ≥ 99, zero open P0/P1, zero skipped in-scope tests, independent check passed |
| `CONDITIONAL` | Index ≥ 90, zero open P0, named owner + date on every open item |
| `NOT-COMPLETE` | Anything else |

The verdict names its cap when one applied ("Index 94 — capped at 95 by 2 skipped in-scope tests"). Never round up, never describe a CONDITIONAL as "essentially certified".

---

## Report of record

Write `docs/reviews/completeness-<slug>-<YYYY-MM-DD>.md`:

```markdown
# Service Completeness: <service>

## Verdict
CERTIFIED | CONDITIONAL | NOT-COMPLETE — Completeness Index NN.N (cap: <none|reason>)

## Completeness Index
| Component | Weight | Value | Numerator / Denominator |
|---|---|---|---|

## Requirement source
Consolidated BRD <path>, version <n>; status at start: CURRENT; status at publication: CURRENT|STALE (<what moved>)

## Scope Card
<as frozen in Phase 0, including ambiguities and who resolved them>

## What was measured vs assumed
<commands run, executed counts, what could not be verified and why>

## Requirement ledger
| ID | Requirement | Impl | Evidence | Test | Test result | Status |
|---|---|---|---|---|---|---|

## Gaps closed this run
| ID | Bucket | Fix | Commit/diff | Verifying test | Result |
|---|---|---|---|---|---|

## Open items
| ID | Severity | Why open | Owner | Target date |
|---|---|---|---|---|

## Blocked on decision
| Requirement ID | Status (OPEN / OPEN-LEGAL) | Candidate values + sources | Question for the owner |
|---|---|---|---|

## Escalations
## Round history
| Round | Open before | Fixed | New found | Open after | Evidence |
|---|---|---|---|---|---|

## Final review findings
## Independent verification
<sample checked, by whom (fresh-context agent), result>

## Remaining risks
```

Then add the report to the project's docs index if it lists review reports for this area.

---

## Escalation Contract — the only reasons to stop early

1. **Destructive DB operation required** — anything that drops, truncates, or rewrites production or mirror data.
2. **Unresolvable requirement ambiguity** — a `SPEC-AMBIGUITY` where the two readings produce materially different software. Present both readings and their consequences; do not pick.
3. **Convergence failure** — two rounds without a strict decrease in open items, or the round budget exhausted.
4. **Out-of-scope architectural work** — closing a gap requires a new service, a contract amendment, a new external integration, or an L/XL build that was never in the scope card.
5. **Large deletion approval** — a repair needs the >50-line surface-before-replace approval.

Everything else — a failing test, a missing component, an unhappy review pass, a phase boundary — is work to do, not a reason to stop.

---

## Resume

`resume` re-runs the 0.2 status check first (a `STALE` result is reported, and the run continues against the frozen Consolidated BRD version named in the ledger), then reads `reports/completeness/<slug>/ledger.json`, reports the round reached and the open count, re-runs Phase 3 on open items only to re-establish current truth (ledger state older than the working tree is not evidence), and continues. It never trusts a stale `PASSING` — a test result from a previous session is re-run or downgraded to `EXISTS_UNRUN`.

---

## Pre-publication checklist

```
[ ] Consolidated BRD built/refreshed in 0.2; consolidation-status.mjs printed CURRENT before Phase 1 (quoted)
[ ] Audit ran against BRD-CONSOLIDATED.md, not a raw BRD; OPEN items listed under "Blocked on decision"
[ ] Scope card frozen, ambiguities resolved by the user (not by me)
[ ] Every ledger row has evidence or a recorded search that failed
[ ] Every test result quotes an executed count from a transcript in round-NN/
[ ] Skip-loudly flag set; zero unexplained skips in in-scope suites
[ ] typecheck run with the real compiler for every touched frontend app
[ ] Every user-impact claim has a traced call path, or is tagged UNVERIFIED
[ ] Every schema claim came from a live \d read this session
[ ] Index components show numerator/denominator; caps named
[ ] Independent fresh-context check ran and passed
[ ] Open items have owners and dates; none say "matches existing posture"
[ ] Report named <topic>-YYYY-MM-DD.md in docs/reviews/; working files in reports/
[ ] The project's i18n + mobile-first checklists run for any user-facing UI change
[ ] No claim of "done" that a reader could not reproduce from the report
```
