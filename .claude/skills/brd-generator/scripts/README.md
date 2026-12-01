# brd-generator Mode B scripts

The deterministic half of consolidation. The model extracts (`claims.yaml`, `source-ledger.yaml`);
these scripts resolve and render, so the same inputs always give the same document.

| Script | Purpose |
|---|---|
| `consolidate.mjs <subject-slug> [--version X.Y --note "why"] [--check]` | Resolve claims per `references/consolidation.md` §6, write `resolution.yaml` and `BRD-CONSOLIDATED.md`, prepend `CHANGELOG.md` when `--version` is given. `--check` runs the §8 checks without writing |
| `consolidation-status.mjs <subject-slug> \| --all` | `CURRENT` (exit 0) / `STALE` (1) / `MISSING` (2). Consumers (`brd-coverage`, `test-case-generator`, `service-completeness`) print this in their report header |

## Installing into a project

Both scripts resolve the repository root as **two directories above themselves**, and expect
`docs/requirements/consolidated/` and `docs/requirements/inbox/` under it. Copy them to
`<repo>/scripts/brd/` — that is the path every skill invokes:

```bash
mkdir -p scripts/brd
cp <skills-dir>/brd-generator/scripts/*.mjs scripts/brd/
npm install --save-dev js-yaml     # the only dependency; check the 14-day rule for the version you pick
```

If the project keeps scripts elsewhere, change `ROOT` in both files and the paths in the skills that
call them (`brd-generator`, `brd-coverage`, `test-case-generator`, `service-completeness`).
