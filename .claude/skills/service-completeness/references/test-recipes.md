# Test recipes (template)

How to write and run tests that mean something in this project. A repository-scoped validation
skill (`<project>-validation-and-qa` or similar) owns the full suite inventory and the evidence
rules; this file is the subset a completeness run keeps reaching for, plus the traps that make a
newly written test lie. **Fill every `<…>` in when the skill is installed**, or delete this file and
point `service-completeness` Phase 2/3 at the project skill.

## Where a new test goes

| Requirement shape | File | Tier |
|---|---|---|
| Route contract, request validation, error code, authz | `<api>/src/<area>.test.ts` | unit |
| DB state, transitions, constraints, audit rows | `<api>/src/<area>.integration.test.ts` | DB |
| Workflow routing, state sequence, queue mapping | `<api>/src/workflow.*.integration.test.ts` | DB |
| Frontend logic, source-analysis, locale parity | `<app>/src/*.test.ts` | unit |
| User journey | `e2e/tests/<feature>.spec.ts` | browser E2E |
| Accessibility of a new surface | extend `<a11y smoke spec>` | browser E2E + axe |

State how a file is assigned to a tier (import-graph walker, filename suffix, config list) so a new
test is not silently left out of the run.

## Running so the result is evidence

```bash
<flag that turns silent DB skips into failures>       # e.g. RUN_DB_TESTS=true
<command that provisions fresh test databases>
<api unit tier> && <api DB tier>
```

- **Green ≠ ran.** Suites that skip when the database is unreachable still exit 0. Quote the summary
  line (`Tests 312 passed | 41 skipped (353)`), never the word "green".
- **Re-provision before a full run.** Test databases accumulate committed state; carried-over state
  produces failures the code does not have.
- **Per-worker databases isolate workers, not files.** Files in one worker share a database
  sequentially. A suite that mutates shared configuration must restore it.

## Browser E2E

```bash
<build the apps the E2E config previews>
<a11y suite>
<feature suites>
```

- Name the real ports and base-URL variables; stale defaults in an old config are a classic trap.
- Name every config that drives a **shared live environment** and keep it at one worker; widening it
  is a change to that environment, not to a test runner.
- Name the environment variable a certification harness needs to actually run instead of self-skipping.
- Describe how scripted logins seed session state.

## Selectors and assertions

- Selector order: `data-testid` → `getByRole(name)` → text. Never CSS classes or XPath.
- Wait on the network, not on time: `await page.waitForResponse(r => r.url().includes('/api/...') && r.status() === 201)`.
- Assert the requirement's observable outcome, not the DOM shape that happens to produce it.
- Note any request path that bypasses the app's `fetch` interceptor (CSRF header, auth header) — a
  raw `XMLHttpRequest` in a test or an upload widget will not carry it.

## Traps that make a new test lie

| Trap | What it looks like | What to do |
|---|---|---|
| Silent DB skip | Suite passes in seconds, `skipped > 0` | Set the skip-loudly flag |
| Stale watcher process | API serves old code after edits, port held | Kill the watcher, restart |
| Bundler build as typecheck | Build green, types never checked | Run the real compiler (`tsc --noEmit`) |
| Frontend reads a field the API never returned | `undefined` renders as a plausible default | `grep` both sides before relying on a field name |
| Dev server publishes local config to a shared environment | A local edit shows up on the shared tier | Check for a running dev process before editing config |
| Test suites that send real messages (OTP, email) | Live traffic from a test run | Those suites must skip before the send |
| Joins on non-unique keys | Row counts explode, assertions pass for the wrong reason | Pre-deduplicate each side with CTEs |
| N+1 over a remote database proxy | A test "times out" that is really just slow | Bulk INSERT or `COPY` |

## Minimum proof per kind of change

| Change | Proof |
|---|---|
| API route / handler | Unit test on contract + authz; integration test on DB effect; executed counts quoted |
| Workflow / routing | DB-tier integration test walking the sequence; signed baseline unchanged or re-signed deliberately |
| Migration | Applied against non-prod, `\d` read after, forward-only, replay-safe or documented one-shot |
| User-facing UI | typecheck + unit + a11y spec + i18n grep + locale parity |
| Published configuration | The published version inspected live — it is authoritative over the file on disk |
