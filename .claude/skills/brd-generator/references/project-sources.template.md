# <Project> source map for consolidation mode (template)

Copy this file to `references/<project>-sources.md` inside the installed `brd-generator` skill and
fill it in. It is the project-specific half of `consolidation.md`: where the two disagree, this file
wins in that repo. It is kept separate so that a re-sync of the generic skill does not erase the
project's rules. **If a sync overwrites SKILL.md, restore the "Modes" section, and keep this file.**

## Where requirement sources live

One row per location that can hold a requirement. Default triage is what a run assumes before it
reads the file; `IN` sources become claims, `OUT-*` sources get a ledger row with the reason.

| Location | What it holds | Default triage |
|---|---|---|
| `docs/requirements/inbox/` | New inputs, named by `consolidation.md` §3.3 | `IN` if about the subject |
| `docs/requirements/<area>/BRD-*.md` / `.docx` | Domain BRDs, including revised and as-built versions | `IN` |
| `docs/requirements/platform/BRD-P*.md` | Cross-cutting rules (fees, notifications, IAM, SLA…) | `IN` for sections that name the subject or that it depends on |
| `docs/spec/**/decisions.yaml` | Operator decision ledgers | `IN` for answered rows only; the answer date is the source date. An `assumption` is **not** a source |
| `docs/delivery/*decision*.md` | Questions put to the owner | Questions. The **answers** are the sources |
| `docs/reviews/*` | Agent-written audits | `OUT-DERIVED`, but mine them for owner rulings they quote and trace each to its origin |
| Generated registers / annexes | Built from the live system | `OUT-DERIVED`; use only to map keys to BRD families |
| Implementation config (service packs, feature flags) | What is built | **Never a requirement source** — this is what coverage checks against |
| `~/Downloads`, email, chat | Where owner files often arrive first | `find ~/Downloads -iname '*<subject term>*'` on every run; ask the user; copy into the inbox before using |

## Owner precedence that modifies pure recency

Rulings the owner has given that act as R6-style guards (`consolidation.md` §6). Examples of the
shape; replace with the project's own:

1. **Legal instruments outrank business documents.** A later BRD that contradicts a notification,
   statutory SOP or delegation order → `OPEN-LEGAL`, never a silent override.
2. **Declared tie-breakers inside one pack** (for example "the workflow map beats the prose when
   both share a date"). Name them here so R5 does not fire for them.
3. **To-Be beats As-Is.** A claim scoped to an as-is variant never competes with a to-be claim.
4. **A live fee or rate does not change on a BRD table alone.** When a BRD figure differs from a
   *published* rate, raise it in §C.1 even if the BRD is newer.

## As-built BRDs

If some BRDs were reconstructed from code, say which. They are sources dated on their issue date. A
later owner-originated source still wins; against an earlier one the as-built BRD wins, tagged
`as-built` so coverage knows the requirement was read off the implementation.

## Rulings that live only in session memory

Assistant memory is **not** a source. Before relying on a remembered ruling: confirm it with the
user, write it to `docs/requirements/inbox/<date>__ruling__<slug>__<name>.md` with the date, who gave
it and the exact words, then consolidate.

## Subject slugs

Use the service key when the subject is one service; a kebab topic for cross-service subjects. The
owner-facing name goes in the document title.

## House rules that still apply

- Every source path cited must exist on disk (`consolidation.md` §8 checks this).
- An ambiguous subject → ask, never a silent pick.
- Consolidated BRDs record requirements, not schema. A table or column named in one must have been
  read live this session or be tagged `UNVERIFIED — schema not reachable`.
- Commit consolidation outputs by pathspec when other sessions share the tree.
