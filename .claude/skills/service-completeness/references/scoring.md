# Completeness Index — the arithmetic

The Index exists so that "is it complete?" has an auditable answer instead of a confident-sounding
one. Every input is a count taken from `ledger.json`. Nothing here is estimated, and nothing is
rounded up.

## Denominator: what "in scope" means

`in_scope` = every ledger item from the Consolidated BRD **minus** items with
`impl.verdict = EXCLUDED` **minus** items whose `req_status` is not `ACTIVE` or `STALE-DEPENDENCY`
(`OPEN`, `OPEN-LEGAL`, `SUPERSEDED`, `WITHDRAWN`, `DROPPED-BY-REPLACEMENT` — per
`brd-generator`'s `references/consolidation.md` §9).

An item may be EXCLUDED only when the **user** excluded it, and the exclusion carries the
requirement ID, the reason, and who decided. Exclusions are listed in the report by ID. An item the
agent decided was "not really in scope" is not an exclusion — it is scope creep in reverse, and the
run's own scope card is what settles it.

`DEFERRED` in the BRD is not an exclusion either. It is an open item with a target phase.

## Components

| Key | Component | Weight | Definition |
|---|---|---|---|
| C1 | Implementation coverage | 0.30 | `impl.verdict == DONE` / `in_scope` |
| C2 | Executable test coverage | 0.30 | `test.verdict == PASSING` / `in_scope` |
| C3 | Execution integrity | 0.15 | `executed` / (`executed` + `skipped`) across in-scope suites, from the Vitest/Playwright summary lines |
| C4 | Review clearance | 0.15 | `1` if zero open P0 **and** zero open P1 findings; `0.5` if zero P0 and ≤2 open P1; else `0` |
| C5 | Cross-cutting gates | 0.10 | `gates_passed` / `gates_applicable` (typecheck, the pre-push gate, bundle budgets, a11y, i18n grep, signed-configuration baseline — the project's list; count only those that apply to the scope) |

```
Index = 100 × (0.30·C1 + 0.30·C2 + 0.15·C3 + 0.15·C4 + 0.10·C5)
```

`PARTIAL`, `STUB`, and `SKELETON` count as **not** DONE for C1. `EXISTS_UNRUN` and `SKIPPED` count
as not PASSING for C2. There is no partial credit — a half-built requirement is a gap with a size,
recorded in the ledger, not 0.5 of a requirement.

## Hard caps

Applied **after** the weighted sum. The lowest applicable cap wins, and the report names it.

| Condition | Cap |
|---|---|
| Any open P0 finding | 70 |
| Scope ambiguity left unanswered by the user | 80 |
| Any open P1 finding | 85 |
| Any in-scope requirement with no executable test at all | 90 |
| Round budget exhausted without convergence | 90 |
| Any skipped in-scope test | 95 |
| Any `UNVERIFIED` claim in the report (schema unread, reachability untraced) | 95 |
| Any `OPEN` / `OPEN-LEGAL` requirement in scope (blocked on decision — excluded from the denominator, so it must not be invisible in the score) | 95 |
| Consolidated BRD not `CURRENT` when Phase 1 started | 90 |
| Independent fresh-context check not run | 85 |

## What ≥99 actually requires

Working backwards, the only way to reach 99 is:

```
C1 = 1.00   every in-scope requirement implemented (or user-excluded, by ID)
C2 ≥ 0.97   ≥97% have an executed, passing test
C3 = 1.00   zero skipped in-scope tests
C4 = 1.00   zero open P0 and zero open P1
C5 = 1.00   every applicable gate passed
→ 100 × (0.300 + 0.291 + 0.150 + 0.150 + 0.100) = 99.1
```

Which is the point: 99 is not a vibe threshold, it is "everything is built, almost everything is
covered by a test that actually ran, and nothing serious is open."

## Reporting rules

- Always print the component table with numerator/denominator. An Index without its components is
  not a measurement, and a reader must be able to recompute it from the report alone.
- Never report the Index as a probability or as "confidence". It is a coverage measure. The honest
  sentence is "94.2 — 3 requirements have no executable test, 1 P1 open", not "94% confident".
- If the ledger is incomplete (the audit could not reach some artifact), the Index is **not
  computed**. Say what was missing. A number derived from a partial ledger is worse than no number,
  because it looks the same as a real one.
- Round down to one decimal.
